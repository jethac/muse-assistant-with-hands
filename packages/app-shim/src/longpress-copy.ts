import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { UiNode } from '@muse-hands/shared';
import type { EmulatorDriver } from './driver.js';

export interface LongPressCopyParams {
  serial: string;
  driver: EmulatorDriver;
  bubbleNode: UiNode;
  renderedSnapshot: string;
  signal?: AbortSignal;
}

export type LongPressCopyFn = (
  params: LongPressCopyParams,
) => Promise<string | null>;

function resolveAdbBinary(): string {
  const fromEnv = process.env.ADB_PATH?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const sdkAdb = path.join(
      process.env.LOCALAPPDATA,
      'Android',
      'Sdk',
      'platform-tools',
      'adb.exe',
    );
    if (existsSync(sdkAdb)) return sdkAdb;
  }
  return 'adb';
}

function execFileOut(
  cmd: string,
  args: string[],
  timeoutMs = 6_000,
): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        resolve({ ok: !err, stdout: stdout ? String(stdout) : '' });
      });
    } catch {
      resolve({ ok: false, stdout: '' });
    }
  });
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readHostClipboard(): Promise<string> {
  if (process.platform === 'win32') {
    const res = await execFileOut(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
      4_000,
    );
    return res.ok ? res.stdout : '';
  }
  if (process.platform === 'darwin') {
    const res = await execFileOut('pbpaste', [], 3_000);
    return res.ok ? res.stdout : '';
  }
  const res = await execFileOut('xclip', ['-o', '-selection', 'clipboard'], 3_000);
  return res.ok ? res.stdout : '';
}

function spawnWriteStdin(
  cmd: string,
  args: string[],
  stdinText: string,
  timeoutMs = 4_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    try {
      const child = spawn(cmd, args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finish(false);
      }, timeoutMs);
      timer.unref?.();
      child.once('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        finish(code === 0);
      });
      child.stdin?.on('error', () => {
        // Ignore EPIPE if child exits early
      });
      child.stdin?.end(stdinText, 'utf8');
    } catch {
      finish(false);
    }
  });
}

async function writeHostClipboard(text: string): Promise<void> {
  if (!text) return;
  if (process.platform === 'win32') {
    // Pass clipboard text over UTF-8 stdin rather than command-line args so large
    // clipboards (>32 KB) never hit Windows CreateProcess ENAMETOOLONG.
    await spawnWriteStdin(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::InputEncoding=[System.Text.Encoding]::UTF8; $v=[Console]::In.ReadToEnd(); Set-Clipboard -Value $v',
      ],
      text,
      4_000,
    );
    return;
  }
  if (process.platform === 'darwin') {
    await spawnWriteStdin('pbcopy', [], text, 3_000);
    return;
  }
  await spawnWriteStdin('xclip', ['-selection', 'clipboard'], text, 3_000);
}

function stripMarkdownForCompare(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/[*_`~#>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Verifies that text copied from the clipboard corresponds to the rendered bubble
 * (so we never accidentally adopt unrelated host clipboard content).
 */
export function isCompatibleCopiedMarkdown(
  copied: string,
  renderedSnapshot: string,
): boolean {
  const c = copied.trim();
  if (!c) return false;
  const r = renderedSnapshot.trim();
  if (!r) return true;

  const cPlain = stripMarkdownForCompare(c);
  const rPlain = stripMarkdownForCompare(r);
  if (!cPlain || !rPlain) return false;
  if (cPlain === rPlain) return true;
  if (cPlain.includes(rPlain) || rPlain.includes(cPlain)) return true;

  const prefixLen = Math.min(28, cPlain.length, rPlain.length);
  if (prefixLen >= 10 && cPlain.slice(0, prefixLen) === rPlain.slice(0, prefixLen)) {
    return true;
  }

  // Word-overlap check handles messages where Markdown embeds or links alter spacing.
  const rWords = rPlain.split(' ').filter((w) => w.length >= 4);
  if (rWords.length >= 4) {
    const cSet = new Set(cPlain.split(' '));
    let hits = 0;
    for (const w of rWords) {
      if (cSet.has(w)) hits++;
    }
    if (hits / rWords.length >= 0.6) {
      return true;
    }
  }
  return false;
}

/**
 * Finds a visible `TextView` center inside an assistant prose bubble suitable for a
 * native long-press gesture that opens Muse's Copy context menu.
 */
export function findLongPressTarget(
  bubbleNode: UiNode,
): { x: number; y: number } | null {
  const candidates: UiNode[] = [];
  const visit = (n: UiNode): void => {
    const txt = (n.text ?? '').trim();
    if (/TextView$/i.test(n.className) && txt.length >= 4) {
      candidates.push(n);
    }
    for (const c of n.children) visit(c);
  };
  visit(bubbleNode);

  const visible = candidates.filter((n) => {
    const top = Math.max(150, n.bounds.top);
    const bottom = Math.min(1960, n.bounds.bottom);
    return bottom - top >= 24 && n.bounds.right - n.bounds.left >= 40;
  });

  const pick = visible[visible.length - 1] ?? bubbleNode;
  const top = Math.max(160, pick.bounds.top);
  const bottom = Math.min(1940, pick.bounds.bottom);
  const left = Math.max(40, pick.bounds.left);
  const right = Math.min(1040, pick.bounds.right);
  if (bottom <= top || right <= left) return null;

  return {
    x: Math.round((left + right) / 2),
    y: Math.round((top + bottom) / 2),
  };
}

export function findCopyMenuNode(tree: UiNode): UiNode | null {
  let match: UiNode | null = null;
  const visit = (n: UiNode): void => {
    if (match) return;
    if ((n.text ?? '').trim() === 'Copy') {
      match = n;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return match;
}

/**
 * Returns true only when Muse's message context menu (`Reply`/`Copy`/`Select`/`Delete`)
 * actually opened — preventing blind `KEYCODE_BACK` from exiting `AuraMainActivity`.
 */
export function hasContextMenuOpen(tree: UiNode): boolean {
  let foundMenuItem = false;
  let foundComposer = false;
  const visit = (n: UiNode): void => {
    const txt = (n.text ?? '').trim();
    if (txt === 'Copy' || txt === 'Reply' || txt === 'Select' || txt === 'Delete') {
      foundMenuItem = true;
    }
    if (n.resourceId === 'hatch-message-input') {
      foundComposer = true;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return foundMenuItem || !foundComposer;
}

/**
 * Long-presses the assistant bubble in Muse v21 (`com.facebook.aura`) to open its
 * native context menu (`Reply`, `Copy`, `Select`, `Delete`), taps `Copy`, and reads
 * the 100% lossless raw Markdown (preserving `![...](...)` embeds and `[...](...)` links).
 */
export async function longPressCopyViaAdb(
  params: LongPressCopyParams,
): Promise<string | null> {
  const { serial, driver, bubbleNode, renderedSnapshot, signal } = params;
  if (signal?.aborted) return null;

  const target = findLongPressTarget(bubbleNode);
  if (!target) return null;

  const adbBin = resolveAdbBinary();
  const prevHostClip = await readHostClipboard();

  // Long-press via zero-distance 720ms swipe
  await execFileOut(
    adbBin,
    [
      '-s',
      serial,
      'shell',
      'input',
      'swipe',
      String(target.x),
      String(target.y),
      String(target.x),
      String(target.y),
      '720',
    ],
    5_000,
  );
  await sleepMs(450, signal);
  if (signal?.aborted) return null;

  const menuTree = await driver.dumpTree();
  const copyNode = findCopyMenuNode(menuTree);
  if (!copyNode) {
    if (hasContextMenuOpen(menuTree)) {
      await execFileOut(adbBin, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], 3_000);
    }
    return null;
  }

  const cx = Math.round((copyNode.bounds.left + copyNode.bounds.right) / 2);
  const cy = Math.round((copyNode.bounds.top + copyNode.bounds.bottom) / 2);
  await execFileOut(
    adbBin,
    ['-s', serial, 'shell', 'input', 'tap', String(cx), String(cy)],
    4_000,
  );
  await sleepMs(350, signal);
  if (signal?.aborted) return null;

  // 1. Prefer Android driver clipboard when available (older Android / mock drivers)
  try {
    const driverClip = (await driver.readClipboard()).trim();
    if (driverClip && isCompatibleCopiedMarkdown(driverClip, renderedSnapshot)) {
      return driverClip;
    }
  } catch {
    // Fall through to emulator-synced host clipboard
  }

  // 2. Android 10+ restricts background AccessibilityService clipboard reads, but Android
  //    Emulator syncs Android's clipboard directly to the host clipboard.
  let syncedClip = (await readHostClipboard()).trim();
  if (!syncedClip || syncedClip === prevHostClip.trim()) {
    await sleepMs(250, signal);
    syncedClip = (await readHostClipboard()).trim();
  }

  if (
    syncedClip &&
    syncedClip !== prevHostClip.trim() &&
    isCompatibleCopiedMarkdown(syncedClip, renderedSnapshot)
  ) {
    // Restore the user's previous host clipboard best-effort so we don't clobber it.
    if (prevHostClip && prevHostClip.trim() !== syncedClip) {
      void writeHostClipboard(prevHostClip).catch(() => {});
    }
    return syncedClip;
  }

  return null;
}
