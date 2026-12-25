import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createUnifiedDiff } from './diff.js';
import { createHandsRuntime } from './index.js';
import { REDACTED_PLACEHOLDER } from './redact.js';
import type { PermissionRequest } from './tools.js';

const execFileAsync = promisify(execFile);

async function withTempWorkspace(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-runtime-'));
  try {
    await fn(root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('read-only tools: fs_read, fs_list, fs_glob, fs_grep, binary guard, and secret redaction', async () => {
  await withTempWorkspace(async (root) => {
    await fs.mkdir(path.join(root, 'src', 'nested'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(root, '.git'), { recursive: true });

    await fs.writeFile(
      path.join(root, 'src', 'app.ts'),
      'export const name = "muse";\nexport function greet() {\n  return `hi ${name}`;\n}\n',
    );
    await fs.writeFile(
      path.join(root, 'src', 'nested', 'secrets.ts'),
      'export const key = "AKIAIOSFODNN7EXAMPLE";\nexport const greetRef = "hello";\n',
    );
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'export const greet = 1;\n');
    await fs.writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await fs.writeFile(path.join(root, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x47]));

    const rt = createHandsRuntime({ workspaceRoot: root, policy: 'strict' });
    assert.ok(rt.listTools().some((t) => t.name === 'fs_read'));
    assert.ok(rt.listTools().some((t) => t.name === 'shell_run'));

    // fs_read line slice + numbering
    const readRes = await rt.execute({
      id: 'r1',
      tool: 'fs_read',
      args: { path: 'src/app.ts', start_line: 2, end_line: 3 },
    });
    assert.equal(readRes.status, 'ok');
    assert.match(readRes.output, /\b2 \| export function greet\(\) \{/);
    assert.match(readRes.output, /\b3 \|   return `hi \$\{name\}`;/);
    assert.equal(readRes.output.includes('1 |'), false);

    // fs_read binary guard
    const binRes = await rt.execute({ id: 'r2', tool: 'fs_read', args: { path: 'bin.dat' } });
    assert.equal(binRes.status, 'error');
    assert.match(binRes.output, /binary/i);

    // fs_read secret redaction
    const secRes = await rt.execute({
      id: 'r3',
      tool: 'fs_read',
      args: { path: 'src/nested/secrets.ts' },
    });
    assert.equal(secRes.status, 'ok');
    assert.equal(secRes.output.includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.ok(secRes.output.includes(REDACTED_PLACEHOLDER));

    // fs_list skips .git and node_modules, respects max_depth
    const listRes = await rt.execute({
      id: 'l1',
      tool: 'fs_list',
      args: { max_depth: 2 },
    });
    assert.equal(listRes.status, 'ok');
    assert.equal(listRes.output.includes('node_modules'), false);
    assert.equal(listRes.output.includes('.git'), false);
    assert.ok(listRes.output.includes('src/app.ts'));
    assert.ok(listRes.output.includes('src/nested/'));
    assert.equal(listRes.output.includes('src/nested/secrets.ts'), false);

    // fs_glob skips .git and node_modules
    const globRes = await rt.execute({
      id: 'g1',
      tool: 'fs_glob',
      args: { pattern: '**/*.ts' },
    });
    assert.equal(globRes.status, 'ok');
    assert.ok(globRes.output.includes('src/app.ts'));
    assert.ok(globRes.output.includes('src/nested/secrets.ts'));
    assert.equal(globRes.output.includes('node_modules'), false);

    // fs_grep (pure-Node fallback works cleanly on Windows without rg)
    const grepRes = await rt.execute({
      id: 'gr1',
      tool: 'fs_grep',
      args: { pattern: 'greet', glob: '**/*.ts', context_lines: 0 },
    });
    assert.equal(grepRes.status, 'ok');
    assert.ok(grepRes.output.includes('src/app.ts:2:'));
    assert.ok(grepRes.output.includes('src/nested/secrets.ts:2:'));
    assert.equal(grepRes.output.includes('node_modules'), false);

    const badRegex = await rt.execute({
      id: 'gr2',
      tool: 'fs_grep',
      args: { pattern: '[unclosed' },
    });
    assert.equal(badRegex.status, 'error');
    assert.match(badRegex.output, /invalid regex/i);
  });
});

test('mutating tools respect strict/workspace-write/full-auto policies and allow_session caching', async () => {
  await withTempWorkspace(async (root) => {
    const prompts: PermissionRequest[] = [];
    let nextDecision: 'allow_once' | 'allow_session' | 'deny' = 'deny';

    const rtStrict = createHandsRuntime({
      workspaceRoot: root,
      policy: 'strict',
      onRequestPermission: async (req) => {
        prompts.push(req);
        return nextDecision;
      },
    });

    // Denied fs_write does not create file and includes diff preview in permission prompt.
    const deniedWrite = await rtStrict.execute({
      id: 'w1',
      tool: 'fs_write',
      args: { path: 'notes.txt', content: 'hello\n' },
    });
    assert.equal(deniedWrite.status, 'denied');
    assert.ok(prompts[0]?.unifiedDiff?.includes('+hello'));
    await assert.rejects(() => fs.access(path.join(root, 'notes.txt')));

    // allow_session caches per tool name (fs_write allowed, fs_edit still asks).
    nextDecision = 'allow_session';
    const w2 = await rtStrict.execute({
      id: 'w2',
      tool: 'fs_write',
      args: { path: 'notes.txt', content: 'hello\nworld\n' },
    });
    assert.equal(w2.status, 'ok');
    assert.equal(prompts.length, 2);

    const w3 = await rtStrict.execute({
      id: 'w3',
      tool: 'fs_write',
      args: { path: 'notes2.txt', content: 'cached\n' },
    });
    assert.equal(w3.status, 'ok');
    assert.equal(prompts.length, 2, 'second fs_write should use allow_session cache');

    nextDecision = 'allow_once';
    const e1 = await rtStrict.execute({
      id: 'e1',
      tool: 'fs_edit',
      args: { path: 'notes.txt', old_text: 'world', new_text: 'hands' },
    });
    assert.equal(e1.status, 'ok');
    assert.equal(prompts.length, 3, 'fs_edit must prompt independently of fs_write');
    assert.ok(e1.unifiedDiff?.includes('-world'));
    assert.ok(e1.unifiedDiff?.includes('+hands'));
    assert.equal(await fs.readFile(path.join(root, 'notes.txt'), 'utf8'), 'hello\nhands\n');

    // Duplicate old_text fails without replace_all.
    await fs.writeFile(path.join(root, 'dup.txt'), 'foo\nfoo\n');
    const dupErr = await rtStrict.execute({
      id: 'e2',
      tool: 'fs_edit',
      args: { path: 'dup.txt', old_text: 'foo', new_text: 'bar' },
    });
    assert.equal(dupErr.status, 'error');
    assert.match(dupErr.output, /matched 2 locations/i);

    const dupOk = await rtStrict.execute({
      id: 'e3',
      tool: 'fs_edit',
      args: { path: 'dup.txt', old_text: 'foo', new_text: 'bar', replace_all: true },
    });
    assert.equal(dupOk.status, 'ok');
    assert.equal(await fs.readFile(path.join(root, 'dup.txt'), 'utf8'), 'bar\nbar\n');

    // workspace-write auto-allows fs_delete but prompts for shell_run.
    let shellPrompted = false;
    const rtWsWrite = createHandsRuntime({
      workspaceRoot: root,
      policy: 'workspace-write',
      onRequestPermission: async (req) => {
        if (req.call.tool === 'shell_run') shellPrompted = true;
        return 'deny';
      },
    });
    const delRes = await rtWsWrite.execute({ id: 'd1', tool: 'fs_delete', args: { path: 'notes2.txt' } });
    assert.equal(delRes.status, 'ok');
    const shRes = await rtWsWrite.execute({ id: 's1', tool: 'shell_run', args: { command: 'echo hi' } });
    assert.equal(shRes.status, 'denied');
    assert.equal(shellPrompted, true);

    // .git writes are blocked even under full-auto.
    const rtFull = createHandsRuntime({ workspaceRoot: root, policy: 'full-auto' });
    const gitWrite = await rtFull.execute({
      id: 'gw1',
      tool: 'fs_write',
      args: { path: '.git/config', content: 'pwned' },
    });
    assert.equal(gitWrite.status, 'error');
    assert.match(gitWrite.output, /\.git/i);
  });
});

test('shell_run executes in scoped cwd, respects timeout and AbortSignal, and truncates output', async () => {
  await withTempWorkspace(async (root) => {
    await fs.mkdir(path.join(root, 'sub'), { recursive: true });
    const rt = createHandsRuntime({
      workspaceRoot: root,
      policy: 'full-auto',
      maxResultChars: 500,
    });

    const okRes = await rt.execute({
      id: 'sh1',
      tool: 'shell_run',
      args: {
        cwd: 'sub',
        command: process.platform === 'win32' ? 'Write-Output "HELLO_SUB"' : 'echo HELLO_SUB',
      },
    });
    assert.equal(okRes.status, 'ok');
    assert.ok(okRes.output.includes('HELLO_SUB'));

    // Timeout test
    const sleepCmd =
      process.platform === 'win32'
        ? 'Start-Sleep -Seconds 10'
        : 'sleep 10';
    const t0 = Date.now();
    const timeoutRes = await rt.execute({
      id: 'sh2',
      tool: 'shell_run',
      args: { command: sleepCmd, timeout_ms: 400 },
    });
    const elapsed = Date.now() - t0;
    assert.equal(timeoutRes.status, 'error');
    assert.match(timeoutRes.output, /timed out/i);
    assert.ok(elapsed < 6000, `expected prompt timeout kill, took ${elapsed}ms`);

    // AbortSignal test
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 300);
    const abortRes = await rt.execute(
      { id: 'sh3', tool: 'shell_run', args: { command: sleepCmd, timeout_ms: 10_000 } },
      controller.signal,
    );
    assert.equal(abortRes.status, 'error');
    assert.match(abortRes.output, /aborted/i);

    // Output truncation test
    const bigCmd =
      process.platform === 'win32'
        ? '"A" * 2000'
        : 'python3 -c "print(\'A\'*2000)" || printf "%2000s" ""';
    const truncRes = await rt.execute({
      id: 'sh4',
      tool: 'shell_run',
      args: { command: bigCmd },
    });
    assert.equal(truncRes.status, 'ok');
    assert.equal(truncRes.truncated, true);
    assert.ok(truncRes.output.length <= 500);
  });
});

test('git_status, git_diff, and git_log work inside a git repo', async () => {
  await withTempWorkspace(async (root) => {
    await execFileAsync('git', ['init'], { cwd: root });
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: root });
    await fs.writeFile(path.join(root, 'README.md'), 'hello\n');
    await execFileAsync('git', ['add', 'README.md'], { cwd: root });
    await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: root });
    await fs.writeFile(path.join(root, 'README.md'), 'hello world\n');

    const rt = createHandsRuntime({ workspaceRoot: root, policy: 'strict' });
    const status = await rt.execute({ id: 'gs', tool: 'git_status', args: {} });
    assert.equal(status.status, 'ok');
    assert.ok(status.output.includes('README.md'));

    const diff = await rt.execute({ id: 'gd', tool: 'git_diff', args: {} });
    assert.equal(diff.status, 'ok');
    assert.ok(diff.output.includes('+hello world'));

    const log = await rt.execute({ id: 'gl', tool: 'git_log', args: { max_count: 5 } });
    assert.equal(log.status, 'ok');
    assert.ok(log.output.includes('initial commit'));
  });
});

test('pullWorkspaceBundle and pushWorkspacePatch round-trip cleanly with filtering & permission gating', async () => {
  await withTempWorkspace(async (root) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.mkdir(path.join(root, '.git'), { recursive: true });

    await fs.writeFile(path.join(root, 'src', 'index.ts'), 'export const v = 1;\nexport const tok = "ghp_1234567890abcdef1234567890abcdef";\n');
    await fs.writeFile(path.join(root, 'src', 'large.txt'), 'x'.repeat(2048));
    await fs.writeFile(path.join(root, 'src', 'icon.bin'), Buffer.from([0x00, 0x01, 0x02]));
    await fs.writeFile(path.join(root, '.env'), 'SECRET=123\n');
    await fs.writeFile(path.join(root, '.env.local'), 'SECRET=456\n');
    await fs.writeFile(path.join(root, 'private.pem'), 'KEY');
    await fs.writeFile(path.join(root, 'server.key'), 'KEY');
    await fs.writeFile(path.join(root, 'node_modules', 'dep', 'a.js'), 'skip');
    await fs.writeFile(path.join(root, 'dist', 'out.js'), 'skip');
    await fs.writeFile(path.join(root, '.git', 'config'), 'skip');

    let patchApproved = false;
    let sawDiff = '';
    const rt = createHandsRuntime({
      workspaceRoot: root,
      policy: 'strict',
      onRequestPermission: async (req) => {
        if (req.call.tool === 'workspace_push_patch') {
          sawDiff = req.unifiedDiff ?? '';
          return patchApproved ? 'allow_once' : 'deny';
        }
        return 'deny';
      },
    });

    const bundle = await rt.pullWorkspaceBundle({ maxFileBytes: 1024 });
    const paths = bundle.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ['src/icon.bin', 'src/index.ts']);
    assert.equal(bundle.fileCount, 2);

    const tsFile = bundle.files.find((f) => f.path === 'src/index.ts')!;
    assert.equal(tsFile.encoding, 'utf8');
    assert.equal(tsFile.content.includes('ghp_1234567890abcdef'), false);
    assert.ok(tsFile.content.includes(REDACTED_PLACEHOLDER));

    const binFile = bundle.files.find((f) => f.path === 'src/icon.bin')!;
    assert.equal(binFile.encoding, 'base64');

    assert.ok(bundle.skippedFiles.includes('.env'));
    assert.ok(bundle.skippedFiles.includes('.env.local'));
    assert.ok(bundle.skippedFiles.includes('private.pem'));
    assert.ok(bundle.skippedFiles.includes('server.key'));
    assert.ok(bundle.skippedFiles.includes('src/large.txt'));

    // Round-trip pushWorkspacePatch: first denied, then allowed.
    const oldIndex = await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8');
    const newIndex = oldIndex.replace('export const v = 1;', 'export const v = 2;');
    const patch = [
      createUnifiedDiff('src/index.ts', oldIndex, newIndex),
      createUnifiedDiff('src/added.ts', null, 'export const added = true;\n'),
    ].join('\n');

    const denied = await rt.pushWorkspacePatch(patch);
    assert.equal(denied.applied, false);
    assert.equal(denied.denied, true);
    assert.ok(sawDiff.includes('+export const v = 2;'));
    await assert.rejects(() => fs.access(path.join(root, 'src', 'added.ts')));

    patchApproved = true;
    const applied = await rt.pushWorkspacePatch(patch);
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.filesTouched, ['src/index.ts', 'src/added.ts']);
    assert.equal(await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8'), newIndex);
    assert.equal(await fs.readFile(path.join(root, 'src', 'added.ts'), 'utf8'), 'export const added = true;\n');

    // Escape patch rejected before permission prompt.
    const escapeResult = await rt.pushWorkspacePatch(
      '--- /dev/null\n+++ b/../pwned.txt\n@@ -0,0 +1,1 @@\n+bad\n',
    );
    assert.equal(escapeResult.applied, false);
    assert.match(escapeResult.error ?? '', /escapes workspace root/i);
  });
});
