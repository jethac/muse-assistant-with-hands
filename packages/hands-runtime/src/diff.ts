import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizePosixPath, type WorkspaceJail } from './jail.js';

export interface SplitText {
  lines: string[];
  eol: '\n' | '\r\n';
  endsWithNewline: boolean;
}

export function splitLinesWithMeta(text: string): SplitText {
  const eol: '\n' | '\r\n' = text.includes('\r\n') ? '\r\n' : '\n';
  if (text.length === 0) {
    return { lines: [], eol, endsWithNewline: false };
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const endsWithNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (endsWithNewline) {
    lines.pop();
  }
  return { lines, eol, endsWithNewline };
}

function joinLinesWithMeta(lines: string[], eol: '\n' | '\r\n', endsWithNewline: boolean): string {
  if (lines.length === 0) return '';
  return lines.join(eol) + (endsWithNewline ? eol : '');
}

type DiffOp =
  | { kind: 'equal'; oldIdx: number; newIdx: number; text: string }
  | { kind: 'delete'; oldIdx: number; text: string }
  | { kind: 'insert'; newIdx: number; text: string };

/**
 * Compute line-level diff operations using prefix/suffix trimming + Myers O((N+M)D)
 * with a fallback for extraordinarily large diffs.
 */
function computeLineDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const ops: DiffOp[] = [];
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) {
    ops.push({ kind: 'equal', oldIdx: start, newIdx: start, text: oldLines[start]! });
    start++;
  }

  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }

  const a = oldLines.slice(start, oldEnd);
  const b = newLines.slice(start, newEnd);
  const n = a.length;
  const m = b.length;

  const maxD = Math.min(n + m, 2000);
  if (n > 0 || m > 0) {
    const midOps = myersDiff(a, b, start, maxD);
    if (midOps !== null) {
      ops.push(...midOps);
    } else {
      // Safe linear fallback for huge divergent inputs.
      for (let i = 0; i < n; i++) {
        ops.push({ kind: 'delete', oldIdx: start + i, text: a[i]! });
      }
      for (let j = 0; j < m; j++) {
        ops.push({ kind: 'insert', newIdx: start + j, text: b[j]! });
      }
    }
  }

  for (let i = 0; i < oldLines.length - oldEnd; i++) {
    ops.push({
      kind: 'equal',
      oldIdx: oldEnd + i,
      newIdx: newEnd + i,
      text: oldLines[oldEnd + i]!,
    });
  }

  return ops;
}

function myersDiff(a: string[], b: string[], offset: number, maxD: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const v = new Map<number, number>();
  v.set(1, 0);
  const trace: Array<Map<number, number>> = [];

  for (let d = 0; d <= maxD; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v.get(k - 1) ?? 0) < (v.get(k + 1) ?? 0))) {
        x = v.get(k + 1) ?? 0;
      } else {
        x = (v.get(k - 1) ?? 0) + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v.set(k, x);
      if (x >= n && y >= m) {
        // Backtrack to construct edit operations.
        const rev: DiffOp[] = [];
        let cx = n;
        let cy = m;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step]!;
          const ck = cx - cy;
          let prevK: number;
          if (ck === -step || (ck !== step && (prevV.get(ck - 1) ?? 0) < (prevV.get(ck + 1) ?? 0))) {
            prevK = ck + 1;
          } else {
            prevK = ck - 1;
          }
          const prevX = prevV.get(prevK) ?? 0;
          const prevY = prevX - prevK;

          while (cx > prevX && cy > prevY) {
            cx--;
            cy--;
            rev.push({ kind: 'equal', oldIdx: offset + cx, newIdx: offset + cy, text: a[cx]! });
          }

          if (cx === prevX) {
            cy--;
            rev.push({ kind: 'insert', newIdx: offset + cy, text: b[cy]! });
          } else {
            cx--;
            rev.push({ kind: 'delete', oldIdx: offset + cx, text: a[cx]! });
          }
        }
        while (cx > 0 && cy > 0) {
          cx--;
          cy--;
          rev.push({ kind: 'equal', oldIdx: offset + cx, newIdx: offset + cy, text: a[cx]! });
        }
        rev.reverse();
        return rev;
      }
    }
  }

  return null;
}

/**
 * Create a clean unified diff for file create (`oldContent === null`),
 * delete (`newContent === null`), or modify operations.
 */
export function createUnifiedDiff(
  relPath: string,
  oldContent: string | null,
  newContent: string | null,
  contextLines = 3,
): string {
  const posix = normalizePosixPath(relPath);
  if (oldContent === newContent) return '';

  const isCreate = oldContent === null;
  const isDelete = newContent === null;

  const oldMeta = splitLinesWithMeta(oldContent ?? '');
  const newMeta = splitLinesWithMeta(newContent ?? '');

  const headerOld = isCreate ? '/dev/null' : `a/${posix}`;
  const headerNew = isDelete ? '/dev/null' : `b/${posix}`;
  const out: string[] = [`--- ${headerOld}`, `+++ ${headerNew}`];

  if (isCreate && newMeta.lines.length === 0) {
    return out.join('\n');
  }
  if (isDelete && oldMeta.lines.length === 0) {
    return out.join('\n');
  }

  const ops = computeLineDiffOps(oldMeta.lines, newMeta.lines);
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== 'equal') changeIndices.push(i);
  }

  if (changeIndices.length === 0) {
    // Only trailing newline or line-ending difference.
    if (oldMeta.endsWithNewline !== newMeta.endsWithNewline && oldMeta.lines.length > 0) {
      const last = oldMeta.lines.length;
      out.push(`@@ -${last},1 +${last},1 @@`);
      out.push(`-${oldMeta.lines[last - 1]!}`);
      if (!oldMeta.endsWithNewline) out.push('\\ No newline at end of file');
      out.push(`+${newMeta.lines[last - 1]!}`);
      if (!newMeta.endsWithNewline) out.push('\\ No newline at end of file');
      return out.join('\n');
    }
    return '';
  }

  // Group changes into hunks separated by at most 2 * contextLines equal lines.
  const ranges: Array<[number, number]> = [];
  let rStart = Math.max(0, changeIndices[0]! - contextLines);
  let rEnd = Math.min(ops.length - 1, changeIndices[0]! + contextLines);

  for (let i = 1; i < changeIndices.length; i++) {
    const idx = changeIndices[i]!;
    const cStart = Math.max(0, idx - contextLines);
    const cEnd = Math.min(ops.length - 1, idx + contextLines);
    if (cStart <= rEnd + 1) {
      rEnd = Math.max(rEnd, cEnd);
    } else {
      ranges.push([rStart, rEnd]);
      rStart = cStart;
      rEnd = cEnd;
    }
  }
  ranges.push([rStart, rEnd]);

  for (const [startIdx, endIdx] of ranges) {
    const slice = ops.slice(startIdx, endIdx + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | null = null;
    let firstNew: number | null = null;

    for (const op of slice) {
      if (op.kind === 'equal') {
        if (firstOld === null) firstOld = op.oldIdx + 1;
        if (firstNew === null) firstNew = op.newIdx + 1;
        oldCount++;
        newCount++;
      } else if (op.kind === 'delete') {
        if (firstOld === null) firstOld = op.oldIdx + 1;
        oldCount++;
      } else {
        if (firstNew === null) firstNew = op.newIdx + 1;
        newCount++;
      }
    }

    const oldStart = oldCount === 0 ? 0 : (firstOld ?? 1);
    const newStart = newCount === 0 ? 0 : (firstNew ?? 1);

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (op.kind === 'equal') {
        out.push(` ${op.text}`);
      } else if (op.kind === 'delete') {
        out.push(`-${op.text}`);
        if (!oldMeta.endsWithNewline && op.oldIdx === oldMeta.lines.length - 1) {
          out.push('\\ No newline at end of file');
        }
      } else {
        out.push(`+${op.text}`);
        if (!newMeta.endsWithNewline && op.newIdx === newMeta.lines.length - 1) {
          out.push('\\ No newline at end of file');
        }
      }
    }
  }

  return out.join('\n');
}

export interface PatchLine {
  kind: 'context' | 'add' | 'del';
  text: string;
  noNewline?: boolean;
}

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: PatchLine[];
}

export interface FilePatch {
  oldPath: string | null;
  newPath: string | null;
  kind: 'create' | 'modify' | 'delete';
  hunks: PatchHunk[];
}

function stripHeaderPath(raw: string): string | null {
  const withoutTimestamp = raw.split('\t')[0]!.trim();
  if (!withoutTimestamp || withoutTimestamp === '/dev/null') return null;
  let cleaned = withoutTimestamp;
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.replace(/\\/g, '/');
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

/** Parse a unified diff (single or multi-file) into structured `FilePatch` entries. */
export function parseUnifiedDiff(unifiedDiff: string): FilePatch[] {
  if (typeof unifiedDiff !== 'string' || !unifiedDiff.trim()) {
    throw new Error('Unified diff is empty');
  }

  const rawLines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');
  // Remove a single trailing empty element produced by ending newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const patches: FilePatch[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i]!;

    // Skip preamble lines until we hit `diff --git` or `--- `.
    if (line.startsWith('diff --git ')) {
      i++;
      while (
        i < rawLines.length &&
        !rawLines[i]!.startsWith('--- ') &&
        !rawLines[i]!.startsWith('diff --git ')
      ) {
        i++;
      }
      if (i >= rawLines.length || !rawLines[i]!.startsWith('--- ')) {
        continue;
      }
    } else if (!line.startsWith('--- ')) {
      i++;
      continue;
    }

    const oldHeader = rawLines[i]!.slice(4);
    i++;
    if (i >= rawLines.length || !rawLines[i]!.startsWith('+++ ')) {
      throw new Error(`Malformed unified diff: expected "+++ " after "--- ${oldHeader}"`);
    }
    const newHeader = rawLines[i]!.slice(4);
    i++;

    const oldPath = stripHeaderPath(oldHeader);
    const newPath = stripHeaderPath(newHeader);

    if (oldPath === null && newPath === null) {
      throw new Error('Malformed unified diff: both --- and +++ paths are /dev/null');
    }

    const kind: FilePatch['kind'] =
      oldPath === null ? 'create' : newPath === null ? 'delete' : 'modify';

    const hunks: PatchHunk[] = [];

    while (i < rawLines.length) {
      const next = rawLines[i]!;
      if (next.startsWith('diff --git ') || next.startsWith('--- ')) {
        break;
      }
      const match = HUNK_HEADER_RE.exec(next);
      if (!match) {
        if (next === '') {
          i++;
          continue;
        }
        throw new Error(`Malformed unified diff hunk header: ${next}`);
      }

      const oldStart = Number.parseInt(match[1]!, 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3]!, 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      i++;

      const hunkLines: PatchLine[] = [];
      let seenOld = 0;
      let seenNew = 0;

      while (i < rawLines.length && (seenOld < oldCount || seenNew < newCount)) {
        const hl = rawLines[i]!;
        if (hl === '\\ No newline at end of file') {
          if (hunkLines.length > 0) {
            hunkLines[hunkLines.length - 1]!.noNewline = true;
          }
          i++;
          continue;
        }
        const prefix = hl[0];
        if (prefix === ' ') {
          hunkLines.push({ kind: 'context', text: hl.slice(1) });
          seenOld++;
          seenNew++;
          i++;
        } else if (prefix === '-') {
          hunkLines.push({ kind: 'del', text: hl.slice(1) });
          seenOld++;
          i++;
        } else if (prefix === '+') {
          hunkLines.push({ kind: 'add', text: hl.slice(1) });
          seenNew++;
          i++;
        } else if (hl === '' && seenOld < oldCount) {
          // Tolerate trailing spaces stripped from blank context lines by chat UIs.
          hunkLines.push({ kind: 'context', text: '' });
          seenOld++;
          seenNew++;
          i++;
        } else {
          throw new Error(`Unexpected line inside hunk for ${newPath ?? oldPath}: ${hl}`);
        }
      }

      // Check for trailing `\ No newline at end of file` right after the hunk counts complete.
      while (i < rawLines.length && rawLines[i] === '\\ No newline at end of file') {
        if (hunkLines.length > 0) {
          hunkLines[hunkLines.length - 1]!.noNewline = true;
        }
        i++;
      }

      if (seenOld !== oldCount || seenNew !== newCount) {
        throw new Error(
          `Hunk line count mismatch for ${newPath ?? oldPath}: expected -${oldCount}/+${newCount}, got -${seenOld}/+${seenNew}`,
        );
      }

      hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines });
    }

    patches.push({ oldPath, newPath, kind, hunks });
  }

  if (patches.length === 0) {
    throw new Error('Unified diff contains no valid file patches');
  }

  return patches;
}

export interface ValidatedPatchTarget {
  patch: FilePatch;
  targetRelPath: string;
  targetAbsPath: string;
  oldAbsPath?: string;
}

/** Validate that every path referenced in every patch stays inside `jail` and outside `.git/`. */
export function validatePatchPaths(patches: FilePatch[], jail: WorkspaceJail): ValidatedPatchTarget[] {
  const validated: ValidatedPatchTarget[] = [];
  for (const patch of patches) {
    let oldAbsPath: string | undefined;
    if (patch.oldPath !== null) {
      const r = jail.resolve(patch.oldPath, {
        allowNonExistent: patch.kind === 'create',
        forbidGit: true,
        forbidRoot: true,
      });
      oldAbsPath = r.absPath;
    }

    const chosen = patch.newPath ?? patch.oldPath!;
    const target = jail.resolve(chosen, {
      allowNonExistent: true,
      forbidGit: true,
      forbidRoot: true,
    });

    validated.push({
      patch,
      targetRelPath: target.relPath,
      targetAbsPath: target.absPath,
      oldAbsPath,
    });
  }
  return validated;
}

function matchesAt(fileLines: string[], expected: string[], startIdx: number): boolean {
  if (startIdx < 0 || startIdx + expected.length > fileLines.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (fileLines[startIdx + i] !== expected[i]) return false;
  }
  return true;
}

function applyHunksToText(
  original: string,
  hunks: PatchHunk[],
  label: string,
): string {
  const meta = splitLinesWithMeta(original);
  const current = [...meta.lines];
  let lineDelta = 0;
  let endsWithNewline = meta.endsWithNewline;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx]!;
    const expectedOld = hunk.lines.filter((l) => l.kind !== 'add').map((l) => l.text);
    const replacementNew = hunk.lines.filter((l) => l.kind !== 'del').map((l) => l.text);

    const nominalIdx =
      hunk.oldCount === 0 && hunk.oldStart === 0
        ? 0
        : Math.max(0, hunk.oldStart - 1 + lineDelta);

    let matchIdx = -1;
    if (matchesAt(current, expectedOld, nominalIdx)) {
      matchIdx = nominalIdx;
    } else {
      // Search for a unique matching position if line numbers shifted.
      const hits: number[] = [];
      for (let pos = 0; pos <= current.length - expectedOld.length; pos++) {
        if (matchesAt(current, expectedOld, pos)) {
          hits.push(pos);
          if (hits.length > 1) break;
        }
      }
      if (hits.length === 1) {
        matchIdx = hits[0]!;
      } else if (hits.length > 1) {
        throw new Error(
          `Ambiguous hunk #${hIdx + 1} for ${label}: multiple candidate locations matched context`,
        );
      } else {
        throw new Error(
          `Hunk #${hIdx + 1} failed to apply to ${label} at line ${hunk.oldStart}`,
        );
      }
    }

    current.splice(matchIdx, expectedOld.length, ...replacementNew);
    lineDelta += replacementNew.length - expectedOld.length;

    const lastLine = hunk.lines[hunk.lines.length - 1];
    if (matchIdx + replacementNew.length === current.length && lastLine) {
      if (lastLine.kind === 'add') {
        endsWithNewline = !lastLine.noNewline;
      }
    }
  }

  return joinLinesWithMeta(current, meta.eol, endsWithNewline);
}

/** Write a file atomically via a same-directory temp file + rename. */
export async function atomicWriteFile(absPath: string, content: string | Buffer): Promise<void> {
  const dir = path.dirname(absPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpName = `.muse-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    await fs.writeFile(tmpPath, content);
    await fs.rename(tmpPath, absPath);
  } catch (err) {
    try {
      await fs.unlink(tmpPath);
    } catch {
      // Ignore cleanup failure.
    }
    throw err;
  }
}

export interface AppliedPatchSummary {
  filesTouched: string[];
  normalizedDiff: string;
}

/**
 * Validate and atomically apply a multi-file unified diff strictly inside `jail`.
 * Computes all target contents and verifies every hunk BEFORE writing any file.
 */
export async function applyUnifiedDiff(
  unifiedDiff: string,
  jail: WorkspaceJail,
): Promise<AppliedPatchSummary> {
  const patches = parseUnifiedDiff(unifiedDiff);
  const targets = validatePatchPaths(patches, jail);

  type PlannedOp =
    | { kind: 'create'; absPath: string; relPath: string; content: string; diff: string }
    | {
        kind: 'modify';
        absPath: string;
        relPath: string;
        original: string;
        content: string;
        diff: string;
      }
    | { kind: 'delete'; absPath: string; relPath: string; original: string; diff: string };

  const planned: PlannedOp[] = [];

  for (const item of targets) {
    const { patch, targetAbsPath, targetRelPath } = item;

    if (patch.kind === 'create') {
      let exists = false;
      try {
        await fs.access(targetAbsPath);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists) {
        throw new Error(`Patch create target already exists: ${targetRelPath}`);
      }
      const addedLines: string[] = [];
      let endsWithNewline = true;
      for (const hunk of patch.hunks) {
        for (const hl of hunk.lines) {
          if (hl.kind !== 'add') {
            throw new Error(`Unexpected non-addition line in new file patch: ${targetRelPath}`);
          }
          addedLines.push(hl.text);
          endsWithNewline = !hl.noNewline;
        }
      }
      const content = joinLinesWithMeta(addedLines, '\n', endsWithNewline);
      planned.push({
        kind: 'create',
        absPath: targetAbsPath,
        relPath: targetRelPath,
        content,
        diff: createUnifiedDiff(targetRelPath, null, content),
      });
    } else if (patch.kind === 'delete') {
      const original = await fs.readFile(targetAbsPath, 'utf8');
      if (patch.hunks.length > 0) {
        // Verify deleted lines match file contents before deleting.
        const after = applyHunksToText(original, patch.hunks, targetRelPath);
        if (after !== '') {
          throw new Error(`Delete patch did not remove full contents of ${targetRelPath}`);
        }
      }
      planned.push({
        kind: 'delete',
        absPath: targetAbsPath,
        relPath: targetRelPath,
        original,
        diff: createUnifiedDiff(targetRelPath, original, null),
      });
    } else {
      const original = await fs.readFile(targetAbsPath, 'utf8');
      const content = applyHunksToText(original, patch.hunks, targetRelPath);
      planned.push({
        kind: 'modify',
        absPath: targetAbsPath,
        relPath: targetRelPath,
        original,
        content,
        diff: createUnifiedDiff(targetRelPath, original, content),
      });
    }
  }

  // Apply all planned mutations with best-effort rollback on unexpected I/O failure.
  const applied: PlannedOp[] = [];
  try {
    for (const op of planned) {
      if (op.kind === 'create' || op.kind === 'modify') {
        await atomicWriteFile(op.absPath, op.content);
      } else {
        await fs.unlink(op.absPath);
      }
      applied.push(op);
    }
  } catch (err) {
    for (let i = applied.length - 1; i >= 0; i--) {
      const prev = applied[i]!;
      try {
        if (prev.kind === 'create') {
          await fs.unlink(prev.absPath);
        } else {
          await atomicWriteFile(prev.absPath, prev.original);
        }
      } catch {
        // Best-effort rollback.
      }
    }
    throw err;
  }

  const filesTouched = planned.map((p) => p.relPath);
  const normalizedDiff = planned.map((p) => p.diff).filter(Boolean).join('\n');
  return { filesTouched, normalizedDiff };
}
