import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
]);

export const DEFAULT_SEARCH_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
]);

export class WorkspaceJailError extends Error {
  readonly code: 'OUTSIDE_WORKSPACE' | 'PROTECTED_GIT' | 'INVALID_PATH' | 'ROOT_FORBIDDEN' | 'SYMLINK_ESCAPE';

  constructor(
    message: string,
    code: WorkspaceJailError['code'] = 'OUTSIDE_WORKSPACE',
  ) {
    super(message);
    this.name = 'WorkspaceJailError';
    this.code = code;
  }
}

export interface ResolvePathOptions {
  /** Allow paths that do not yet exist (validates nearest existing ancestor). */
  allowNonExistent?: boolean;
  /** Reject paths inside `.git/` or equal to `.git`. */
  forbidGit?: boolean;
  /** Reject the workspace root directory itself. */
  forbidRoot?: boolean;
}

export interface ResolvedWorkspacePath {
  absPath: string;
  relPath: string;
  exists: boolean;
}

/** Normalize separators to POSIX forward slashes and strip redundant `./`. */
export function normalizePosixPath(p: string): string {
  const replaced = p.replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed = replaced.replace(/^\.\//, '');
  if (trimmed === '.' || trimmed === '') return '';
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

/** Returns true if any segment of a relative path is `.git` (case-insensitive). */
export function hasGitSegment(relPath: string): boolean {
  const normalized = normalizePosixPath(relPath);
  if (!normalized) return false;
  return normalized.split('/').some((seg) => seg.toLowerCase() === '.git');
}

/** Returns true if a file path matches sensitive patterns excluded from workspace bundles. */
export function isSensitiveBundlePath(relPath: string): boolean {
  const normalized = normalizePosixPath(relPath);
  if (!normalized) return false;
  const segments = normalized.split('/');
  const base = segments[segments.length - 1]!.toLowerCase();

  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) {
    return true;
  }
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa' || base === 'id_dsa') {
    return true;
  }
  return false;
}

/**
 * Compare whether `candidateAbs` is equal to or contained within `rootAbs`.
 * Case-insensitive on Windows to defend against NTFS casing bypasses and drive-letter differences.
 */
function isWithinRoot(rootAbs: string, candidateAbs: string): boolean {
  const normRoot = process.platform === 'win32' ? path.resolve(rootAbs).toLowerCase() : path.resolve(rootAbs);
  const normCandidate = process.platform === 'win32' ? path.resolve(candidateAbs).toLowerCase() : path.resolve(candidateAbs);
  const rel = path.relative(normRoot, normCandidate);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    throw err;
  }
}

/**
 * Strict filesystem jail rooted at a canonicalized `workspaceRoot`.
 * Guards against `../` traversal, absolute escapes, null bytes, symlink escapes
 * (including dangling symlinks), and mutations targeting `.git/`.
 */
export class WorkspaceJail {
  readonly root: string;

  constructor(workspaceRoot: string) {
    if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
      throw new WorkspaceJailError('workspaceRoot must be a non-empty string', 'INVALID_PATH');
    }
    if (workspaceRoot.includes('\0')) {
      throw new WorkspaceJailError('workspaceRoot contains null byte', 'INVALID_PATH');
    }
    const resolved = path.resolve(workspaceRoot);
    this.root = fs.realpathSync(resolved);
  }

  /** Returns true if an already-canonicalized absolute path lies inside the jail. */
  contains(absPath: string): boolean {
    return isWithinRoot(this.root, absPath);
  }

  /** Returns POSIX-normalized path relative to `root`. */
  relativePosix(absPath: string): string {
    const rel = path.relative(this.root, absPath);
    return normalizePosixPath(rel);
  }

  /**
   * Resolve a user-supplied path (relative or absolute) and enforce strict jail containment.
   */
  resolve(userPath: string, options: ResolvePathOptions = {}): ResolvedWorkspacePath {
    if (typeof userPath !== 'string') {
      throw new WorkspaceJailError('Path must be a string', 'INVALID_PATH');
    }
    if (userPath.includes('\0')) {
      throw new WorkspaceJailError('Path contains null byte', 'INVALID_PATH');
    }

    const candidate = path.resolve(this.root, userPath || '.');

    // First lexical containment check before touching the filesystem.
    if (!isWithinRoot(this.root, candidate)) {
      throw new WorkspaceJailError(
        `Path escapes workspace root: ${userPath}`,
        'OUTSIDE_WORKSPACE',
      );
    }

    // Walk segments from root downward so intermediate symlinks and dangling symlinks are checked.
    const lexRel = path.relative(this.root, candidate);
    const segments = lexRel ? lexRel.split(path.sep).filter(Boolean) : [];
    let current = this.root;
    let exists = true;

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const next = path.join(current, seg);
      const stat = lstatOrNull(next);

      if (stat === null) {
        if (!options.allowNonExistent) {
          // Return lexically validated candidate so callers can surface ENOENT cleanly,
          // after verifying the existing prefix stayed inside the jail.
          const remaining = segments.slice(i);
          const finalAbs = path.join(current, ...remaining);
          if (!isWithinRoot(this.root, finalAbs)) {
            throw new WorkspaceJailError(`Path escapes workspace root: ${userPath}`, 'OUTSIDE_WORKSPACE');
          }
          exists = false;
          current = finalAbs;
          break;
        }
        const remaining = segments.slice(i);
        const finalAbs = path.join(current, ...remaining);
        if (!isWithinRoot(this.root, finalAbs)) {
          throw new WorkspaceJailError(`Path escapes workspace root: ${userPath}`, 'OUTSIDE_WORKSPACE');
        }
        exists = false;
        current = finalAbs;
        break;
      }

      if (stat.isSymbolicLink()) {
        const realTarget = realpathOrNull(next);
        if (realTarget !== null) {
          if (!isWithinRoot(this.root, realTarget)) {
            throw new WorkspaceJailError(
              `Symlink target escapes workspace root: ${userPath}`,
              'SYMLINK_ESCAPE',
            );
          }
          current = realTarget;
          continue;
        }
        // Dangling symlink: resolve its link target lexically and verify containment.
        const linkTarget = fs.readlinkSync(next);
        const resolvedLink = path.resolve(path.dirname(next), linkTarget);
        if (!isWithinRoot(this.root, resolvedLink)) {
          throw new WorkspaceJailError(
            `Dangling symlink target escapes workspace root: ${userPath}`,
            'SYMLINK_ESCAPE',
          );
        }
        // Also walk nearest existing ancestor of the dangling symlink target.
        let probe = resolvedLink;
        while (true) {
          const ancestorReal = realpathOrNull(probe);
          if (ancestorReal !== null) {
            if (!isWithinRoot(this.root, ancestorReal)) {
              throw new WorkspaceJailError(
                `Dangling symlink ancestor escapes workspace root: ${userPath}`,
                'SYMLINK_ESCAPE',
              );
            }
            break;
          }
          const parent = path.dirname(probe);
          if (parent === probe) break;
          probe = parent;
        }
        exists = false;
        const remaining = segments.slice(i + 1);
        current = remaining.length > 0 ? path.join(resolvedLink, ...remaining) : resolvedLink;
        if (!isWithinRoot(this.root, current)) {
          throw new WorkspaceJailError(
            `Symlink target escapes workspace root: ${userPath}`,
            'SYMLINK_ESCAPE',
          );
        }
        break;
      }

      current = next;
    }

    // Final realpath check if it exists on disk.
    if (exists) {
      const finalReal = realpathOrNull(current);
      if (finalReal !== null) {
        if (!isWithinRoot(this.root, finalReal)) {
          throw new WorkspaceJailError(
            `Realpath escapes workspace root: ${userPath}`,
            'SYMLINK_ESCAPE',
          );
        }
        current = finalReal;
      }
    }

    const relPath = normalizePosixPath(path.relative(this.root, current));
    const lexRelPosix = normalizePosixPath(lexRel);

    if (options.forbidRoot && (relPath === '' || lexRelPosix === '')) {
      throw new WorkspaceJailError('Operation on workspace root is forbidden', 'ROOT_FORBIDDEN');
    }

    if (options.forbidGit && (hasGitSegment(relPath) || hasGitSegment(lexRelPosix))) {
      throw new WorkspaceJailError(
        `Access to .git/ is forbidden for mutating operations: ${userPath}`,
        'PROTECTED_GIT',
      );
    }

    return { absPath: current, relPath, exists };
  }
}

/** Expand simple `{a,b}` brace groups (handles nested braces). */
function expandBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf('{');
  if (openIdx === -1) return [pattern];

  let depth = 0;
  let closeIdx = -1;
  const parts: string[] = [];
  let partStart = openIdx + 1;

  for (let i = openIdx; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        closeIdx = i;
        parts.push(pattern.slice(partStart, i));
        break;
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }

  if (closeIdx === -1) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const out: string[] = [];
  for (const part of parts) {
    for (const expanded of expandBraces(prefix + part + suffix)) {
      out.push(expanded);
    }
  }
  return out;
}

function singleGlobToRegexSource(glob: string): string {
  const p = normalizePosixPath(glob);
  let src = '';
  let i = 0;

  while (i < p.length) {
    const ch = p[i]!;
    if (ch === '\\' && i + 1 < p.length) {
      src += p[i + 1]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (p[i + 1] === '*') {
        // Handle `**/` matching zero or more directories.
        if (p[i + 2] === '/') {
          src += '(?:.*/)?';
          i += 3;
          continue;
        }
        src += '.*';
        i += 2;
        continue;
      }
      src += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      src += '[^/]';
      i++;
      continue;
    }
    if (ch === '[') {
      const end = p.indexOf(']', i + 1);
      if (end !== -1) {
        let body = p.slice(i + 1, end);
        if (body.startsWith('!')) {
          body = '^' + body.slice(1);
        }
        src += `[${body}]`;
        i = end + 1;
        continue;
      }
    }
    src += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    i++;
  }

  return src;
}

/**
 * Compile a POSIX glob pattern (`**`, `*`, `?`, `[abc]`, `{a,b}`) into a RegExp
 * matching normalized relative paths.
 */
export function globToRegExp(pattern: string, caseInsensitive = process.platform === 'win32'): RegExp {
  const expanded = expandBraces(pattern);
  const body =
    expanded.length === 1
      ? singleGlobToRegexSource(expanded[0]!)
      : `(?:${expanded.map(singleGlobToRegexSource).join('|')})`;
  return new RegExp(`^${body}$`, caseInsensitive ? 'i' : '');
}
