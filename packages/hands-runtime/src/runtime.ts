import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  HandsToolCall,
  HandsToolResult,
  PermissionDecision,
  PermissionPolicy,
  WorkspaceBundle,
  WorkspaceBundleFile,
} from '@muse-hands/shared';
import {
  applyUnifiedDiff,
  atomicWriteFile,
  createUnifiedDiff,
  parseUnifiedDiff,
  validatePatchPaths,
} from './diff.js';
import {
  DEFAULT_SEARCH_SKIP_DIRS,
  DEFAULT_SKIP_DIRS,
  WorkspaceJail,
  WorkspaceJailError,
  globToRegExp,
  isSensitiveBundlePath,
  normalizePosixPath,
} from './jail.js';
import { redactSecrets } from './redact.js';
import type {
  ApplyPatchResult,
  HandsRuntime,
  HandsRuntimeOptions,
  PullBundleOptions,
  ToolDescriptor,
} from './tools.js';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_RESULT_CHARS = 12_000;
const DEFAULT_SHELL_TIMEOUT_MS = 30_000;
const DEFAULT_BUNDLE_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const DEFAULT_BUNDLE_MAX_FILE_BYTES = 512 * 1024;
const BINARY_PROBE_BYTES = 8192;

const TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: 'fs_read',
    mutating: false,
    description: 'Read a text file inside the workspace with line numbers and optional start_line/end_line.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        start_line: { type: 'integer', minimum: 1 },
        end_line: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
    },
  },
  {
    name: 'fs_list',
    mutating: false,
    description: 'List files and directories inside the workspace up to max_depth (skips .git and node_modules).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        max_depth: { type: 'integer', minimum: 1 },
      },
    },
  },
  {
    name: 'fs_glob',
    mutating: false,
    description: 'Find workspace files matching a glob pattern (skips .git and node_modules).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        max_results: { type: 'integer', minimum: 1 },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'fs_grep',
    mutating: false,
    description: 'Regex search across workspace files using ripgrep when available or pure-Node fallback.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        path: { type: 'string' },
        glob: { type: 'string' },
        case_sensitive: { type: 'boolean' },
        context_lines: { type: 'integer', minimum: 0 },
        max_results: { type: 'integer', minimum: 1 },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'git_status',
    mutating: false,
    description: 'Inspect working tree status via git status --short --branch.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_diff',
    mutating: false,
    description: 'Inspect unstaged or staged git diff.',
    inputSchema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'git_log',
    mutating: false,
    description: 'Inspect recent git commit history.',
    inputSchema: {
      type: 'object',
      properties: {
        max_count: { type: 'integer', minimum: 1 },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'fs_edit',
    mutating: true,
    description: 'Perform an exact unique search/replace edit with unified diff preview.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string' },
        new_text: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'fs_write',
    mutating: true,
    description: 'Create or overwrite a workspace file atomically with unified diff preview.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'fs_delete',
    mutating: true,
    description: 'Delete a file inside the workspace (blocks .git/ and workspace root).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
    },
  },
  {
    name: 'shell_run',
    mutating: true,
    description: 'Run a scoped shell command (pwsh on Windows, bash on POSIX) inside the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 1 },
      },
      required: ['command'],
    },
  },
];

const WORKSPACE_MUTATING_TOOLS = new Set(['fs_edit', 'fs_write', 'fs_delete', 'workspace_push_patch']);

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function truncateOutput(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const omitted = text.length - maxChars;
  const marker = `\n\n... [truncated ${omitted} chars] ...\n\n`;
  if (maxChars <= marker.length + 32) {
    return { text: text.slice(0, maxChars), truncated: true };
  }
  const budget = maxChars - marker.length;
  const headLen = Math.ceil(budget * 0.65);
  const tailLen = budget - headLen;
  return {
    text: text.slice(0, headLen) + marker + text.slice(text.length - tailLen),
    truncated: true,
  };
}

function getStringArg(args: Record<string, unknown>, key: string, required = false): string | undefined {
  const val = args[key];
  if (val === undefined || val === null) {
    if (required) throw new Error(`Missing required string argument "${key}"`);
    return undefined;
  }
  if (typeof val !== 'string') {
    throw new Error(`Argument "${key}" must be a string`);
  }
  return val;
}

function getIntArg(
  args: Record<string, unknown>,
  key: string,
  min?: number,
): number | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val)) {
    throw new Error(`Argument "${key}" must be an integer`);
  }
  if (min !== undefined && val < min) {
    throw new Error(`Argument "${key}" must be >= ${min}`);
  }
  return val;
}

function getBoolArg(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined || val === null) return undefined;
  if (typeof val !== 'boolean') {
    throw new Error(`Argument "${key}" must be a boolean`);
  }
  return val;
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.unref();
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    }
  }
}

async function detectRipgrep(): Promise<boolean> {
  try {
    await execFileAsync('rg', ['--version'], { timeout: 2000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function escapeLines(lines: string[], startLine: number): string {
  const endLine = startLine + lines.length - 1;
  const width = Math.max(4, String(endLine).length);
  return lines
    .map((line, i) => `${String(startLine + i).padStart(width, ' ')} | ${line}`)
    .join('\n');
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function isAbortError(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

async function walkFiles(
  jail: WorkspaceJail,
  startAbs: string,
  skipDirs: Set<string>,
  onFile: (absPath: string, relPath: string) => Promise<void> | void,
  onSkip?: (relPath: string, reason: string) => void,
): Promise<void> {
  const stack: string[] = [startAbs];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    const subdirs: string[] = [];
    for (const entry of entries) {
      const name = entry.name;
      const fullPath = path.join(dir, name);
      const relPath = jail.relativePosix(fullPath);

      if (entry.isSymbolicLink()) {
        try {
          const resolved = jail.resolve(relPath);
          const stat = await fs.stat(resolved.absPath);
          if (stat.isDirectory()) {
            if (skipDirs.has(name) || skipDirs.has(name.toLowerCase())) continue;
            // Avoid symlink cycles by skipping symlinked directories during bulk walk.
            onSkip?.(relPath, 'symlink directory');
          } else if (stat.isFile()) {
            await onFile(resolved.absPath, relPath);
          }
        } catch (err) {
          if (err instanceof WorkspaceJailError) {
            onSkip?.(relPath, 'symlink outside workspace');
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        if (skipDirs.has(name) || skipDirs.has(name.toLowerCase())) continue;
        subdirs.push(fullPath);
      } else if (entry.isFile()) {
        await onFile(fullPath, relPath);
      }
    }

    // Push in reverse so stack pops alphabetically.
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]!);
    }
  }
}

export function createHandsRuntime(options: HandsRuntimeOptions): HandsRuntime {
  const jail = new WorkspaceJail(options.workspaceRoot);
  const policy: PermissionPolicy = options.policy ?? 'strict';
  const redactEnabled = options.redactSecrets !== false;
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const defaultShellTimeoutMs = options.shellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const onRequestPermission = options.onRequestPermission;

  const sessionAllowedTools = new Set<string>();
  let rgAvailablePromise: Promise<boolean> | null = null;

  function checkRgAvailable(): Promise<boolean> {
    if (!rgAvailablePromise) {
      rgAvailablePromise = detectRipgrep();
    }
    return rgAvailablePromise;
  }

  function scrub(text: string): string {
    return redactEnabled ? redactSecrets(text) : text;
  }

  function finishResult(
    id: string,
    tool: string,
    status: HandsToolResult['status'],
    rawOutput: string,
    unifiedDiff?: string,
  ): HandsToolResult {
    const scrubbedOutput = scrub(rawOutput);
    const { text, truncated } = truncateOutput(scrubbedOutput, maxResultChars);
    const result: HandsToolResult = {
      id,
      tool,
      status,
      output: text,
    };
    if (unifiedDiff !== undefined) {
      result.unifiedDiff = scrub(unifiedDiff);
    }
    if (truncated) {
      result.truncated = true;
    }
    return result;
  }

  async function requestApproval(
    call: HandsToolCall,
    summary: string,
    extras?: { unifiedDiff?: string; commandPreview?: string },
  ): Promise<{ allowed: boolean; decision: PermissionDecision; reason?: string }> {
    if (policy === 'full-auto') {
      return { allowed: true, decision: 'allow_once' };
    }
    if (policy === 'workspace-write' && WORKSPACE_MUTATING_TOOLS.has(call.tool)) {
      return { allowed: true, decision: 'allow_once' };
    }
    if (sessionAllowedTools.has(call.tool)) {
      return { allowed: true, decision: 'allow_session' };
    }
    if (!onRequestPermission) {
      return {
        allowed: false,
        decision: 'deny',
        reason: `Permission denied for "${call.tool}" under policy "${policy}" (no permission handler configured)`,
      };
    }

    const decision = await onRequestPermission({
      call,
      summary,
      unifiedDiff: extras?.unifiedDiff,
      commandPreview: extras?.commandPreview,
    });

    if (decision === 'allow_session') {
      sessionAllowedTools.add(call.tool);
      return { allowed: true, decision };
    }
    if (decision === 'allow_once') {
      return { allowed: true, decision };
    }
    return {
      allowed: false,
      decision: 'deny',
      reason: `User denied permission for "${call.tool}"`,
    };
  }

  async function runGit(args: string[], signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: jail.root,
      timeout: defaultShellTimeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '' };
  }

  async function execFsRead(call: HandsToolCall): Promise<HandsToolResult> {
    const userPath = getStringArg(call.args, 'path', true)!;
    const startLine = getIntArg(call.args, 'start_line', 1);
    const endLine = getIntArg(call.args, 'end_line', 1);

    const resolved = jail.resolve(userPath);
    const buf = await fs.readFile(resolved.absPath);
    if (isBinaryBuffer(buf)) {
      return finishResult(
        call.id,
        call.tool,
        'error',
        `Cannot read binary file "${resolved.relPath}" (${buf.length} bytes)`,
      );
    }

    const text = buf.toString('utf8');
    if (text.length === 0) {
      return finishResult(call.id, call.tool, 'ok', `(empty file: ${resolved.relPath})`);
    }

    const normalized = text.replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    if (normalized.endsWith('\n')) lines.pop();

    const totalLines = lines.length;
    const start = Math.min(startLine ?? 1, Math.max(1, totalLines));
    const end = Math.min(endLine ?? totalLines, totalLines);

    if (start > end) {
      return finishResult(
        call.id,
        call.tool,
        'error',
        `Invalid line range ${startLine}-${endLine} for file with ${totalLines} lines`,
      );
    }

    const slice = lines.slice(start - 1, end);
    const header = `${resolved.relPath} (lines ${start}-${end} of ${totalLines})`;
    return finishResult(call.id, call.tool, 'ok', `${header}\n${escapeLines(slice, start)}`);
  }

  async function execFsList(call: HandsToolCall): Promise<HandsToolResult> {
    const userPath = getStringArg(call.args, 'path') ?? '.';
    const maxDepth = getIntArg(call.args, 'max_depth', 1) ?? 3;
    const resolved = jail.resolve(userPath);

    const lines: string[] = [];

    async function visit(dirAbs: string, depth: number): Promise<void> {
      let entries;
      try {
        entries = await fs.readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (entry.isDirectory() && DEFAULT_SEARCH_SKIP_DIRS.has(entry.name.toLowerCase())) {
          continue;
        }
        const childAbs = path.join(dirAbs, entry.name);
        const childRel = jail.relativePosix(childAbs);
        if (entry.isDirectory()) {
          lines.push(`${childRel}/`);
          if (depth < maxDepth) {
            await visit(childAbs, depth + 1);
          }
        } else {
          lines.push(childRel);
        }
      }
    }

    const stat = await fs.stat(resolved.absPath);
    if (!stat.isDirectory()) {
      return finishResult(call.id, call.tool, 'error', `Not a directory: ${resolved.relPath || '.'}`);
    }

    await visit(resolved.absPath, 1);
    return finishResult(
      call.id,
      call.tool,
      'ok',
      lines.length > 0 ? lines.join('\n') : '(empty directory)',
    );
  }

  async function execFsGlob(call: HandsToolCall): Promise<HandsToolResult> {
    const pattern = getStringArg(call.args, 'pattern', true)!;
    const userPath = getStringArg(call.args, 'path') ?? '.';
    const maxResults = getIntArg(call.args, 'max_results', 1) ?? 500;

    const resolved = jail.resolve(userPath);
    const regex = globToRegExp(pattern);
    const matches: string[] = [];

    await walkFiles(jail, resolved.absPath, DEFAULT_SEARCH_SKIP_DIRS, (_abs, rel) => {
      if (matches.length >= maxResults) return;
      const baseRel =
        resolved.relPath && rel.startsWith(`${resolved.relPath}/`)
          ? rel.slice(resolved.relPath.length + 1)
          : rel;
      if (regex.test(baseRel) || regex.test(rel)) {
        matches.push(rel);
      }
    });

    if (matches.length === 0) {
      return finishResult(call.id, call.tool, 'ok', `(no files matched "${pattern}")`);
    }
    const suffix = matches.length >= maxResults ? `\n(limited to ${maxResults} results)` : '';
    return finishResult(call.id, call.tool, 'ok', matches.join('\n') + suffix);
  }

  async function pureNodeGrep(
    searchRootAbs: string,
    searchRootRel: string,
    regex: RegExp,
    globFilter: RegExp | null,
    contextLines: number,
    maxResults: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const output: string[] = [];
    let matchCount = 0;

    await walkFiles(jail, searchRootAbs, DEFAULT_SEARCH_SKIP_DIRS, async (absPath, relPath) => {
      if (matchCount >= maxResults || isAbortError(signal)) return;

      const relFromSearch =
        searchRootRel && relPath.startsWith(`${searchRootRel}/`)
          ? relPath.slice(searchRootRel.length + 1)
          : relPath;
      if (globFilter && !globFilter.test(relFromSearch) && !globFilter.test(relPath)) {
        return;
      }

      let buf: Buffer;
      try {
        buf = await fs.readFile(absPath);
      } catch {
        return;
      }
      if (isBinaryBuffer(buf)) return;

      const text = buf.toString('utf8').replace(/\r\n/g, '\n');
      const lines = text.split('\n');
      if (text.endsWith('\n')) lines.pop();

      for (let i = 0; i < lines.length; i++) {
        if (matchCount >= maxResults) break;
        const line = lines[i]!;
        regex.lastIndex = 0;
        if (!regex.test(line)) continue;

        matchCount++;
        if (contextLines === 0) {
          output.push(`${relPath}:${i + 1}:${line}`);
        } else {
          const from = Math.max(0, i - contextLines);
          const to = Math.min(lines.length - 1, i + contextLines);
          for (let j = from; j <= to; j++) {
            const sep = j === i ? ':' : '-';
            output.push(`${relPath}${sep}${j + 1}${sep}${lines[j]!}`);
          }
          if (matchCount < maxResults) {
            output.push('--');
          }
        }
      }
    });

    return output;
  }

  async function execFsGrep(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const pattern = getStringArg(call.args, 'pattern', true)!;
    const userPath = getStringArg(call.args, 'path') ?? '.';
    const globPattern = getStringArg(call.args, 'glob');
    const caseSensitive = getBoolArg(call.args, 'case_sensitive') ?? true;
    const contextLines = getIntArg(call.args, 'context_lines', 0) ?? 0;
    const maxResults = getIntArg(call.args, 'max_results', 1) ?? 200;

    // Validate regex upfront.
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, caseSensitive ? '' : 'i');
    } catch (err) {
      return finishResult(call.id, call.tool, 'error', `Invalid regex "${pattern}": ${getErrorMessage(err)}`);
    }

    const resolved = jail.resolve(userPath);
    const stat = await fs.stat(resolved.absPath);
    const hasRg = await checkRgAvailable();

    if (hasRg) {
      const rgArgs = [
        '--line-number',
        '--no-heading',
        '--color',
        'never',
        '--hidden',
        '--glob',
        '!.git',
        '--glob',
        '!node_modules',
      ];
      if (!caseSensitive) rgArgs.push('-i');
      if (contextLines > 0) rgArgs.push('-C', String(contextLines));
      if (globPattern) rgArgs.push('--glob', globPattern);
      rgArgs.push('--max-count', String(maxResults));
      rgArgs.push('--', pattern, resolved.absPath);

      try {
        const { stdout } = await execFileAsync('rg', rgArgs, {
          cwd: jail.root,
          timeout: defaultShellTimeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          windowsHide: true,
          signal,
        });
        const formatted = stdout
          .trimEnd()
          .replace(/\r\n/g, '\n')
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            if (line.startsWith(jail.root)) {
              const stripped = line.slice(jail.root.length).replace(/^[\\/]/, '');
              return normalizePosixPath(stripped);
            }
            return line;
          })
          .join('\n');
        return finishResult(call.id, call.tool, 'ok', formatted || `(no matches for "${pattern}")`);
      } catch (err) {
        const execErr = err as { code?: number | string };
        // Exit code 1 means zero matches in ripgrep.
        if (execErr.code === 1) {
          return finishResult(call.id, call.tool, 'ok', `(no matches for "${pattern}")`);
        }
        // If rg vanished or failed to spawn, fall through to pure-Node search.
        if (execErr.code !== 'ENOENT') {
          return finishResult(call.id, call.tool, 'error', `ripgrep failed: ${getErrorMessage(err)}`);
        }
      }
    }

    // Pure-Node recursive fallback.
    const globFilter = globPattern ? globToRegExp(globPattern) : null;
    if (stat.isFile()) {
      const buf = await fs.readFile(resolved.absPath);
      if (isBinaryBuffer(buf)) {
        return finishResult(call.id, call.tool, 'ok', `(binary file skipped: ${resolved.relPath})`);
      }
      const lines = buf.toString('utf8').replace(/\r\n/g, '\n').split('\n');
      const matches: string[] = [];
      for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
        regex.lastIndex = 0;
        if (regex.test(lines[i]!)) {
          matches.push(`${resolved.relPath}:${i + 1}:${lines[i]!}`);
        }
      }
      return finishResult(call.id, call.tool, 'ok', matches.join('\n') || `(no matches for "${pattern}")`);
    }

    const matches = await pureNodeGrep(
      resolved.absPath,
      resolved.relPath,
      regex,
      globFilter,
      contextLines,
      maxResults,
      signal,
    );
    return finishResult(call.id, call.tool, 'ok', matches.join('\n') || `(no matches for "${pattern}")`);
  }

  async function execGitStatus(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const { stdout } = await runGit(['status', '--short', '--branch'], signal);
    return finishResult(call.id, call.tool, 'ok', stdout.trimEnd() || '(clean working tree)');
  }

  async function execGitDiff(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const staged = getBoolArg(call.args, 'staged') ?? false;
    const userPath = getStringArg(call.args, 'path');
    const args = ['diff'];
    if (staged) args.push('--cached');
    if (userPath) {
      const resolved = jail.resolve(userPath, { allowNonExistent: true });
      args.push('--', resolved.relPath || '.');
    }
    const { stdout } = await runGit(args, signal);
    return finishResult(call.id, call.tool, 'ok', stdout.trimEnd() || '(no diff)');
  }

  async function execGitLog(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const maxCount = getIntArg(call.args, 'max_count', 1) ?? 20;
    const userPath = getStringArg(call.args, 'path');
    const args = ['log', `--max-count=${maxCount}`, '--oneline', '--decorate'];
    if (userPath) {
      const resolved = jail.resolve(userPath, { allowNonExistent: true });
      args.push('--', resolved.relPath || '.');
    }
    const { stdout } = await runGit(args, signal);
    return finishResult(call.id, call.tool, 'ok', stdout.trimEnd() || '(no commits)');
  }

  async function execFsEdit(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const userPath = getStringArg(call.args, 'path', true)!;
    const oldText = getStringArg(call.args, 'old_text', true)!;
    const newText = getStringArg(call.args, 'new_text', true)!;
    const replaceAll = getBoolArg(call.args, 'replace_all') ?? false;

    if (oldText.length === 0) {
      return finishResult(call.id, call.tool, 'error', 'Argument "old_text" must be non-empty');
    }

    const resolved = jail.resolve(userPath, { forbidGit: true, forbidRoot: true });
    const original = await fs.readFile(resolved.absPath, 'utf8');
    const occurrences = countOccurrences(original, oldText);

    if (occurrences === 0) {
      return finishResult(
        call.id,
        call.tool,
        'error',
        `old_text was not found in "${resolved.relPath}"`,
      );
    }
    if (occurrences > 1 && !replaceAll) {
      return finishResult(
        call.id,
        call.tool,
        'error',
        `old_text matched ${occurrences} locations in "${resolved.relPath}"; provide more surrounding context or set replace_all=true`,
      );
    }

    const updated = replaceAll
      ? original.split(oldText).join(newText)
      : original.replace(oldText, () => newText);

    const unifiedDiff = createUnifiedDiff(resolved.relPath, original, updated);
    const approval = await requestApproval(
      call,
      `Edit ${resolved.relPath} (${replaceAll ? occurrences : 1} replacement${occurrences === 1 || !replaceAll ? '' : 's'})`,
      { unifiedDiff },
    );

    if (!approval.allowed) {
      return finishResult(call.id, call.tool, 'denied', approval.reason ?? 'Permission denied', unifiedDiff);
    }
    if (isAbortError(signal)) {
      return finishResult(call.id, call.tool, 'error', 'Operation aborted before write');
    }

    await atomicWriteFile(resolved.absPath, updated);
    return finishResult(
      call.id,
      call.tool,
      'ok',
      `Edited ${resolved.relPath} (${replaceAll ? occurrences : 1} replacement${occurrences === 1 || !replaceAll ? '' : 's'})`,
      unifiedDiff,
    );
  }

  async function execFsWrite(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const userPath = getStringArg(call.args, 'path', true)!;
    const content = getStringArg(call.args, 'content', true)!;

    const resolved = jail.resolve(userPath, {
      allowNonExistent: true,
      forbidGit: true,
      forbidRoot: true,
    });

    let oldContent: string | null = null;
    try {
      oldContent = await fs.readFile(resolved.absPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }

    const action = oldContent === null ? 'Create' : 'Overwrite';
    const unifiedDiff = createUnifiedDiff(resolved.relPath, oldContent, content);
    const approval = await requestApproval(call, `${action} ${resolved.relPath}`, { unifiedDiff });

    if (!approval.allowed) {
      return finishResult(call.id, call.tool, 'denied', approval.reason ?? 'Permission denied', unifiedDiff);
    }
    if (isAbortError(signal)) {
      return finishResult(call.id, call.tool, 'error', 'Operation aborted before write');
    }

    await atomicWriteFile(resolved.absPath, content);
    return finishResult(
      call.id,
      call.tool,
      'ok',
      `${action === 'Create' ? 'Created' : 'Wrote'} ${resolved.relPath} (${Buffer.byteLength(content, 'utf8')} bytes)`,
      unifiedDiff,
    );
  }

  async function execFsDelete(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const userPath = getStringArg(call.args, 'path', true)!;
    const resolved = jail.resolve(userPath, { forbidGit: true, forbidRoot: true });
    const stat = await fs.lstat(resolved.absPath);
    if (stat.isDirectory()) {
      return finishResult(
        call.id,
        call.tool,
        'error',
        `Refusing to delete directory "${resolved.relPath}"; fs_delete only removes files`,
      );
    }

    const approval = await requestApproval(call, `Delete ${resolved.relPath}`);
    if (!approval.allowed) {
      return finishResult(call.id, call.tool, 'denied', approval.reason ?? 'Permission denied');
    }
    if (isAbortError(signal)) {
      return finishResult(call.id, call.tool, 'error', 'Operation aborted before delete');
    }

    await fs.unlink(resolved.absPath);
    return finishResult(call.id, call.tool, 'ok', `Deleted ${resolved.relPath}`);
  }

  async function execShellRun(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    const command = getStringArg(call.args, 'command', true)!;
    const cwdArg = getStringArg(call.args, 'cwd') ?? '.';
    const timeoutMs = getIntArg(call.args, 'timeout_ms', 1) ?? defaultShellTimeoutMs;

    const resolvedCwd = jail.resolve(cwdArg);
    const approval = await requestApproval(
      call,
      `Run shell command in ${resolvedCwd.relPath || '.'}`,
      { commandPreview: command },
    );
    if (!approval.allowed) {
      return finishResult(call.id, call.tool, 'denied', approval.reason ?? 'Permission denied');
    }
    if (isAbortError(signal)) {
      return finishResult(call.id, call.tool, 'error', 'Command aborted before launch');
    }

    const shellBin = process.platform === 'win32' ? 'pwsh' : 'bash';
    const shellArgs =
      process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-lc', command];

    return new Promise<HandsToolResult>((resolve) => {
      const child = spawn(shellBin, shellArgs, {
        cwd: resolvedCwd.absPath,
        env: {
          ...process.env,
          CI: '1',
          GIT_TERMINAL_PROMPT: '0',
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });

      const MAX_CAPTURED = Math.max(maxResultChars * 4, 65_536);
      let stdout = '';
      let stderr = '';
      let stdoutOverflow = false;
      let stderrOverflow = false;
      let timedOut = false;
      let aborted = false;
      let settled = false;

      const appendBounded = (buf: Buffer, isErr: boolean): void => {
        const chunk = buf.toString('utf8');
        if (isErr) {
          if (stderr.length < MAX_CAPTURED) {
            stderr += chunk.slice(0, MAX_CAPTURED - stderr.length);
            if (stderr.length >= MAX_CAPTURED) stderrOverflow = true;
          } else {
            stderrOverflow = true;
          }
        } else {
          if (stdout.length < MAX_CAPTURED) {
            stdout += chunk.slice(0, MAX_CAPTURED - stdout.length);
            if (stdout.length >= MAX_CAPTURED) stdoutOverflow = true;
          } else {
            stdoutOverflow = true;
          }
        }
      };

      child.stdout?.on('data', (d: Buffer) => appendBounded(d, false));
      child.stderr?.on('data', (d: Buffer) => appendBounded(d, true));

      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child);
      }, timeoutMs);

      const onAbort = (): void => {
        aborted = true;
        killProcessTree(child);
      };

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const done = (code: number | null, err?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);

        const parts: string[] = [];
        if (aborted) parts.push('[aborted]');
        else if (timedOut) parts.push(`[timed out after ${timeoutMs}ms]`);
        if (err) parts.push(`[spawn error: ${err.message}]`);
        parts.push(`exit_code=${code ?? 'null'}`);
        if (stdout) parts.push(`--- stdout ---\n${stdout.trimEnd()}${stdoutOverflow ? '\n[stdout buffer truncated]' : ''}`);
        if (stderr) parts.push(`--- stderr ---\n${stderr.trimEnd()}${stderrOverflow ? '\n[stderr buffer truncated]' : ''}`);

        const status: HandsToolResult['status'] =
          !aborted && !timedOut && !err && code === 0 ? 'ok' : 'error';
        resolve(finishResult(call.id, call.tool, status, parts.join('\n')));
      };

      child.once('error', (err) => done(null, err));
      child.once('close', (code) => done(code));
    });
  }

  async function execute(call: HandsToolCall, signal?: AbortSignal): Promise<HandsToolResult> {
    if (isAbortError(signal)) {
      return finishResult(call.id, call.tool, 'error', 'Operation aborted');
    }

    try {
      switch (call.tool) {
        case 'fs_read':
          return await execFsRead(call);
        case 'fs_list':
          return await execFsList(call);
        case 'fs_glob':
          return await execFsGlob(call);
        case 'fs_grep':
          return await execFsGrep(call, signal);
        case 'git_status':
          return await execGitStatus(call, signal);
        case 'git_diff':
          return await execGitDiff(call, signal);
        case 'git_log':
          return await execGitLog(call, signal);
        case 'fs_edit':
          return await execFsEdit(call, signal);
        case 'fs_write':
          return await execFsWrite(call, signal);
        case 'fs_delete':
          return await execFsDelete(call, signal);
        case 'shell_run':
          return await execShellRun(call, signal);
        default:
          return finishResult(call.id, call.tool, 'error', `Unknown tool: ${call.tool}`);
      }
    } catch (err) {
      return finishResult(call.id, call.tool, 'error', getErrorMessage(err));
    }
  }

  async function pullWorkspaceBundle(bundleOptions: PullBundleOptions = {}): Promise<WorkspaceBundle> {
    const maxTotalBytes = bundleOptions.maxTotalBytes ?? DEFAULT_BUNDLE_MAX_TOTAL_BYTES;
    const maxFileBytes = bundleOptions.maxFileBytes ?? DEFAULT_BUNDLE_MAX_FILE_BYTES;
    const includeRegexes = bundleOptions.includePatterns?.map((p) => globToRegExp(p)) ?? null;

    const files: WorkspaceBundleFile[] = [];
    const skippedFiles: string[] = [];
    let totalBytes = 0;

    await walkFiles(
      jail,
      jail.root,
      DEFAULT_SKIP_DIRS,
      async (absPath, relPath) => {
        if (isSensitiveBundlePath(relPath)) {
          skippedFiles.push(relPath);
          return;
        }
        if (includeRegexes && !includeRegexes.some((re) => re.test(relPath))) {
          return;
        }

        const stat = await fs.stat(absPath);
        if (stat.size > maxFileBytes) {
          skippedFiles.push(relPath);
          return;
        }

        const rawBuf = await fs.readFile(absPath);
        const binary = isBinaryBuffer(rawBuf);
        let encoding: 'utf8' | 'base64';
        let content: string;
        let sizeBytes: number;

        if (binary) {
          encoding = 'base64';
          content = rawBuf.toString('base64');
          sizeBytes = rawBuf.length;
        } else {
          encoding = 'utf8';
          content = scrub(rawBuf.toString('utf8'));
          sizeBytes = Buffer.byteLength(content, 'utf8');
        }

        if (sizeBytes > maxFileBytes || totalBytes + sizeBytes > maxTotalBytes) {
          skippedFiles.push(relPath);
          return;
        }

        totalBytes += sizeBytes;
        files.push({ path: relPath, encoding, content, sizeBytes });
      },
      (relPath) => {
        skippedFiles.push(relPath);
      },
    );

    let gitHead: string | undefined;
    let gitBranch: string | undefined;
    try {
      const headRes = await runGit(['rev-parse', 'HEAD']);
      gitHead = headRes.stdout.trim() || undefined;
      const branchRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
      const br = branchRes.stdout.trim();
      gitBranch = br && br !== 'HEAD' ? br : undefined;
    } catch {
      // Not a git repository or git unavailable.
    }

    return {
      workspaceRootName: path.basename(jail.root),
      gitHead,
      gitBranch,
      createdAt: new Date().toISOString(),
      fileCount: files.length,
      totalBytes,
      skippedFiles: skippedFiles.sort(),
      files,
    };
  }

  async function pushWorkspacePatch(
    unifiedDiff: string,
    signal?: AbortSignal,
  ): Promise<ApplyPatchResult> {
    if (isAbortError(signal)) {
      return {
        applied: false,
        filesTouched: [],
        summary: 'Patch aborted',
        unifiedDiff,
        error: 'Operation aborted',
      };
    }

    let targets;
    try {
      const patches = parseUnifiedDiff(unifiedDiff);
      targets = validatePatchPaths(patches, jail);
    } catch (err) {
      return {
        applied: false,
        filesTouched: [],
        summary: 'Patch validation failed',
        unifiedDiff,
        error: getErrorMessage(err),
      };
    }

    const targetPaths = targets.map((t) => t.targetRelPath);
    const call: HandsToolCall = {
      id: 'workspace_push_patch',
      tool: 'workspace_push_patch',
      args: { files: targetPaths },
    };

    const approval = await requestApproval(
      call,
      `Apply unified patch to ${targetPaths.length} file${targetPaths.length === 1 ? '' : 's'}: ${targetPaths.join(', ')}`,
      { unifiedDiff },
    );

    if (!approval.allowed) {
      return {
        applied: false,
        filesTouched: [],
        summary: approval.reason ?? 'Patch denied',
        unifiedDiff,
        denied: true,
      };
    }

    if (isAbortError(signal)) {
      return {
        applied: false,
        filesTouched: [],
        summary: 'Patch aborted before apply',
        unifiedDiff,
        error: 'Operation aborted',
      };
    }

    try {
      const applied = await applyUnifiedDiff(unifiedDiff, jail);
      return {
        applied: true,
        filesTouched: applied.filesTouched,
        summary: `Applied patch to ${applied.filesTouched.length} file${applied.filesTouched.length === 1 ? '' : 's'}: ${applied.filesTouched.join(', ')}`,
        unifiedDiff: applied.normalizedDiff || unifiedDiff,
      };
    } catch (err) {
      return {
        applied: false,
        filesTouched: [],
        summary: 'Patch failed to apply',
        unifiedDiff,
        error: getErrorMessage(err),
      };
    }
  }

  return {
    workspaceRoot: jail.root,
    policy,
    listTools: () => TOOL_DESCRIPTORS.map((d) => ({ ...d })),
    execute,
    pullWorkspaceBundle,
    pushWorkspacePatch,
  };
}
