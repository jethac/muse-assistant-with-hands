import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  WorkspaceJail,
  WorkspaceJailError,
  globToRegExp,
  hasGitSegment,
  isSensitiveBundlePath,
} from './jail.js';

async function withTempDirs(fn: (root: string, outside: string) => Promise<void>): Promise<void> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-jail-'));
  const root = path.join(base, 'workspace');
  const outside = path.join(base, 'workspace-evil');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  try {
    await fn(root, outside);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

test('WorkspaceJail resolves valid paths and blocks traversal/absolute/sibling escapes', async () => {
  await withTempDirs(async (root, outside) => {
    const jail = new WorkspaceJail(root);
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    await fs.writeFile(path.join(outside, 'secret.txt'), 'nope');

    const ok = jail.resolve('src/a.ts');
    assert.equal(ok.relPath, 'src/a.ts');
    assert.equal(ok.exists, true);

    assert.throws(
      () => jail.resolve('../workspace-evil/secret.txt'),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'OUTSIDE_WORKSPACE',
    );
    assert.throws(
      () => jail.resolve(path.join(outside, 'secret.txt')),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'OUTSIDE_WORKSPACE',
    );
    assert.throws(
      () => jail.resolve('src/a.ts\0.txt'),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'INVALID_PATH',
    );
  });
});

test('WorkspaceJail enforces forbidGit and forbidRoot', async () => {
  await withTempDirs(async (root) => {
    const jail = new WorkspaceJail(root);
    await fs.mkdir(path.join(root, '.git', 'hooks'), { recursive: true });
    await fs.writeFile(path.join(root, '.git', 'config'), '[core]\n');

    assert.equal(hasGitSegment('.git/config'), true);
    assert.equal(hasGitSegment('sub/.GIT/hooks/pre-commit'), true);
    assert.equal(hasGitSegment('src/git-utils.ts'), false);

    assert.throws(
      () => jail.resolve('.git/config', { forbidGit: true }),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'PROTECTED_GIT',
    );
    assert.throws(
      () => jail.resolve('.git/new-hook', { allowNonExistent: true, forbidGit: true }),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'PROTECTED_GIT',
    );
    assert.throws(
      () => jail.resolve('.', { forbidRoot: true }),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'ROOT_FORBIDDEN',
    );
    // Read-only resolve without forbidGit still works inside workspace.
    const readGit = jail.resolve('.git/config');
    assert.equal(readGit.relPath, '.git/config');
  });
});

test('WorkspaceJail blocks directory junction / symlink escape and dangling external symlink', async () => {
  await withTempDirs(async (root, outside) => {
    const jail = new WorkspaceJail(root);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'TOP_SECRET');
    const dirLink = path.join(root, 'escape_dir');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(outside, dirLink, linkType);

    assert.throws(
      () => jail.resolve('escape_dir/secret.txt'),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'SYMLINK_ESCAPE',
    );
    assert.throws(
      () => jail.resolve('escape_dir/new-file.txt', { allowNonExistent: true }),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'SYMLINK_ESCAPE',
    );

    // Inside-workspace directory link is permitted.
    const innerDir = path.join(root, 'real_inner');
    await fs.mkdir(innerDir, { recursive: true });
    await fs.writeFile(path.join(innerDir, 'ok.txt'), 'ok');
    const innerLink = path.join(root, 'inner_link');
    await fs.symlink(innerDir, innerLink, linkType);
    const resolvedInner = jail.resolve('inner_link/ok.txt');
    assert.equal(resolvedInner.relPath, 'real_inner/ok.txt');

    // Attempt file symlink test where OS permits it without admin privileges.
    try {
      const fileLink = path.join(root, 'escape_file.txt');
      await fs.symlink(path.join(outside, 'secret.txt'), fileLink, 'file');
      assert.throws(
        () => jail.resolve('escape_file.txt'),
        (err: unknown) => err instanceof WorkspaceJailError && err.code === 'SYMLINK_ESCAPE',
      );
      const danglingLink = path.join(root, 'dangling_escape.txt');
      await fs.symlink(path.join(outside, 'missing-target.txt'), danglingLink, 'file');
      assert.throws(
        () => jail.resolve('dangling_escape.txt', { allowNonExistent: true }),
        (err: unknown) => err instanceof WorkspaceJailError && err.code === 'SYMLINK_ESCAPE',
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') {
        throw err;
      }
    }
  });
});

test('globToRegExp and isSensitiveBundlePath handle expected patterns', () => {
  const tsGlob = globToRegExp('**/*.ts');
  assert.equal(tsGlob.test('index.ts'), true);
  assert.equal(tsGlob.test('src/a/b.ts'), true);
  assert.equal(tsGlob.test('src/a/b.js'), false);

  const srcBrace = globToRegExp('src/**/*.{ts,tsx}');
  assert.equal(srcBrace.test('src/app.tsx'), true);
  assert.equal(srcBrace.test('src/deep/file.ts'), true);
  assert.equal(srcBrace.test('test/file.ts'), false);

  assert.equal(isSensitiveBundlePath('.env'), true);
  assert.equal(isSensitiveBundlePath('apps/web/.env.production'), true);
  assert.equal(isSensitiveBundlePath('certs/server.pem'), true);
  assert.equal(isSensitiveBundlePath('keys/deploy.key'), true);
  assert.equal(isSensitiveBundlePath('src/env.ts'), false);
});
