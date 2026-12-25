import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyUnifiedDiff, createUnifiedDiff, parseUnifiedDiff } from './diff.js';
import { WorkspaceJail, WorkspaceJailError } from './jail.js';

async function withTempWorkspace(fn: (root: string, jail: WorkspaceJail) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-diff-'));
  try {
    const jail = new WorkspaceJail(root);
    await fn(root, jail);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test('createUnifiedDiff and applyUnifiedDiff handle create, modify, and delete atomically', async () => {
  await withTempWorkspace(async (root, jail) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    const oldMod = 'line1\nline2\nline3\nline4\nline5\n';
    const newMod = 'line1\nline2-updated\nline3\nline4\nline5\nline6\n';
    await fs.writeFile(path.join(root, 'src', 'mod.txt'), oldMod);

    const oldDel = 'delete me\nsecond line\n';
    await fs.writeFile(path.join(root, 'src', 'gone.txt'), oldDel);

    const patch = [
      createUnifiedDiff('src/mod.txt', oldMod, newMod),
      createUnifiedDiff('src/new.txt', null, 'hello\nworld\n'),
      createUnifiedDiff('src/gone.txt', oldDel, null),
    ].join('\n');

    const parsed = parseUnifiedDiff(patch);
    assert.equal(parsed.length, 3);

    const res = await applyUnifiedDiff(patch, jail);
    assert.deepEqual(res.filesTouched, ['src/mod.txt', 'src/new.txt', 'src/gone.txt']);
    assert.equal(await fs.readFile(path.join(root, 'src', 'mod.txt'), 'utf8'), newMod);
    assert.equal(await fs.readFile(path.join(root, 'src', 'new.txt'), 'utf8'), 'hello\nworld\n');
    await assert.rejects(() => fs.access(path.join(root, 'src', 'gone.txt')));
  });
});

test('applyUnifiedDiff leaves disk untouched when a later hunk fails', async () => {
  await withTempWorkspace(async (root, jail) => {
    await fs.writeFile(path.join(root, 'a.txt'), 'alpha\nbeta\n');
    await fs.writeFile(path.join(root, 'b.txt'), 'one\ntwo\n');

    const patch = [
      createUnifiedDiff('a.txt', 'alpha\nbeta\n', 'alpha\nBETA\n'),
      '--- a/b.txt',
      '+++ b/b.txt',
      '@@ -1,2 +1,2 @@',
      ' one',
      '-DOES_NOT_MATCH',
      '+TWO',
    ].join('\n');

    await assert.rejects(() => applyUnifiedDiff(patch, jail), /failed to apply/i);
    assert.equal(await fs.readFile(path.join(root, 'a.txt'), 'utf8'), 'alpha\nbeta\n');
    assert.equal(await fs.readFile(path.join(root, 'b.txt'), 'utf8'), 'one\ntwo\n');
  });
});

test('applyUnifiedDiff preserves CRLF line endings and handles shifted hunks', async () => {
  await withTempWorkspace(async (root, jail) => {
    const crlfOriginal = 'header\r\nfoo\r\nbar\r\nbaz\r\n';
    await fs.writeFile(path.join(root, 'win.txt'), crlfOriginal);

    const shiftedPatch = [
      '--- a/win.txt',
      '+++ b/win.txt',
      '@@ -10,2 +10,2 @@',
      '-bar',
      '+BAR',
      ' baz',
    ].join('\n');

    await applyUnifiedDiff(shiftedPatch, jail);
    assert.equal(
      await fs.readFile(path.join(root, 'win.txt'), 'utf8'),
      'header\r\nfoo\r\nBAR\r\nbaz\r\n',
    );
  });
});

test('applyUnifiedDiff rejects traversal and .git targets before modifying anything', async () => {
  await withTempWorkspace(async (_root, jail) => {
    const escapePatch = [
      '--- /dev/null',
      '+++ b/../outside.txt',
      '@@ -0,0 +1,1 @@',
      '+evil',
    ].join('\n');
    await assert.rejects(
      () => applyUnifiedDiff(escapePatch, jail),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'OUTSIDE_WORKSPACE',
    );

    const gitPatch = [
      '--- /dev/null',
      '+++ b/.git/hooks/post-checkout',
      '@@ -0,0 +1,1 @@',
      '+#!/bin/sh',
    ].join('\n');
    await assert.rejects(
      () => applyUnifiedDiff(gitPatch, jail),
      (err: unknown) => err instanceof WorkspaceJailError && err.code === 'PROTECTED_GIT',
    );
  });
});
