import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { TurnAttachment, UiNode } from '@muse-hands/shared';
import type { EmulatorDriver } from './driver.js';

export interface AttachMediaParams {
  serial: string;
  driver: EmulatorDriver;
  attachments: TurnAttachment[];
  attachButton: UiNode;
  signal?: AbortSignal;
}

export interface AttachMediaResult {
  attachedCount: number;
  remotePaths: string[];
}

export type AttachMediaFn = (
  params: AttachMediaParams,
) => Promise<AttachMediaResult>;

const REMOTE_PICTURES_DIR = '/sdcard/Pictures/muse_bridge';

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
  timeoutMs = 15_000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        stdout: stdout ? String(stdout) : '',
        stderr: stderr ? String(stderr) : '',
      });
    });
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

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'image.jpg';
}

export function findPhotoPickerTiles(tree: UiNode): UiNode[] {
  const tiles: UiNode[] = [];
  const visit = (n: UiNode): void => {
    const desc = (n.contentDesc ?? '').trim();
    if (/^(Photo|Video) taken on /i.test(desc)) {
      tiles.push(n);
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  // Sort top-to-bottom, left-to-right (newest photo is top-left).
  tiles.sort((a, b) => {
    const rowDiff = a.bounds.top - b.bounds.top;
    if (Math.abs(rowDiff) > 40) return rowDiff;
    return a.bounds.left - b.bounds.left;
  });
  return tiles;
}

export function isPhotoTileSelected(tile: UiNode): boolean {
  let selected = false;
  const visit = (n: UiNode): void => {
    if (selected) return;
    const desc = (n.contentDesc ?? '').trim();
    if (/^Selected$/i.test(desc) || /,\s*Selected\b/i.test(desc)) {
      selected = true;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tile);
  return selected;
}

export function parseSelectedCount(tree: UiNode): number {
  let countFromBanner: number | null = null;
  const visit = (n: UiNode): void => {
    if (countFromBanner !== null) return;
    const desc = (n.contentDesc ?? '').trim();
    const m = /^(\d+)\s+photos?\s+or\s+videos?\s+selected$/i.exec(desc);
    if (m) {
      countFromBanner = Number.parseInt(m[1]!, 10);
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  if (countFromBanner !== null && Number.isFinite(countFromBanner)) {
    return countFromBanner;
  }
  return findPhotoPickerTiles(tree).filter((t) => isPhotoTileSelected(t)).length;
}

export function findSelectionBarSafeMaxY(tree: UiNode): number {
  const screenHeight = tree.bounds.bottom > 0 ? tree.bounds.bottom : 2400;
  // Reserve the bottom ~14.5% of the screen (y >= ~2052 on 2400px displays) where
  // Android 16 Photo Picker's floating SelectionBar ("Deselect all", "Preview", "Done")
  // renders on top of the grid once the first tile is selected.
  let safeMaxY = Math.round(screenHeight * 0.855);
  const visit = (n: UiNode): void => {
    const desc = (n.contentDesc ?? '').trim();
    const txt = (n.text ?? '').trim();
    const isSelectionBarControl =
      /^Deselect all$/i.test(desc) ||
      /^\d+\s+photos?\s+or\s+videos?\s+selected$/i.test(desc) ||
      /^(Done|Add)(?:\s*\(?\d+\)?)?$/i.test(txt) ||
      /^Preview$/i.test(txt);
    if (isSelectionBarControl && n.bounds.top > screenHeight * 0.6) {
      // Subtract 60px margin for Material button touch target padding above the text/icon.
      safeMaxY = Math.min(safeMaxY, n.bounds.top - 60);
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return safeMaxY;
}

/**
 * Returns Photo Picker tiles whose tap center lies strictly above the floating bottom
 * SelectionBar (preventing taps on row 2 from accidentally hitting "Deselect all" or "Done").
 */
export function findSafePhotoPickerTiles(tree: UiNode): UiNode[] {
  const safeMaxY = findSelectionBarSafeMaxY(tree);
  return findPhotoPickerTiles(tree).filter((tile) => {
    const cy = Math.round((tile.bounds.top + tile.bounds.bottom) / 2);
    return tile.bounds.top >= 160 && cy < safeMaxY;
  });
}

export function findPhotoPickerConfirmNode(tree: UiNode): UiNode | null {
  let match: UiNode | null = null;
  const visit = (n: UiNode): void => {
    if (match) return;
    const txt = (n.text ?? '').trim();
    const desc = (n.contentDesc ?? '').trim();
    if (
      /^(Done|Add)(?:\s*\(?\d+\)?)?$/i.test(txt) ||
      /^(Done|Add)(?:\s*\(?\d+\)?)?$/i.test(desc)
    ) {
      match = n;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return match;
}

function findNodeByExactDesc(tree: UiNode, expected: string): UiNode | null {
  let match: UiNode | null = null;
  const target = expected.toLowerCase();
  const visit = (n: UiNode): void => {
    if (match) return;
    if ((n.contentDesc ?? '').trim().toLowerCase() === target) {
      match = n;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return match;
}

function findNodeByExactText(tree: UiNode, expected: string): UiNode | null {
  let match: UiNode | null = null;
  const target = expected.toLowerCase();
  const visit = (n: UiNode): void => {
    if (match) return;
    if ((n.text ?? '').trim().toLowerCase() === target) {
      match = n;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return match;
}

function hasMuseComposer(tree: UiNode): boolean {
  let found = false;
  const visit = (n: UiNode): void => {
    if (found) return;
    if (n.resourceId === 'hatch-message-input') {
      found = true;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return found;
}

function findAttachButton(tree: UiNode): UiNode | null {
  let match: UiNode | null = null;
  const visit = (n: UiNode): void => {
    if (match) return;
    if ((n.contentDesc ?? '').includes('Add attachment')) {
      match = n;
      return;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return match;
}

async function isSoftKeyboardShown(adbBin: string, serial: string): Promise<boolean> {
  const res = await execFileOut(adbBin, ['-s', serial, 'shell', 'dumpsys', 'input_method'], 5_000);
  return /mInputShown=true/i.test(res.stdout);
}

export function countUploadedAttachmentPreviews(tree: UiNode): {
  previewCount: number;
  hasSendButton: boolean;
} {
  let viewImageCount = 0;
  let removeAttachmentCount = 0;
  let hasSendButton = false;
  const visit = (n: UiNode): void => {
    const desc = (n.contentDesc ?? '').trim();
    if (desc === 'View image') {
      viewImageCount++;
    } else if (desc === 'Remove attachment') {
      removeAttachmentCount++;
    }
    if (n.resourceId === 'hatch-send-button' || desc === 'Send message') {
      hasSendButton = true;
    }
    for (const c of n.children) visit(c);
  };
  visit(tree);
  return {
    previewCount: Math.max(viewImageCount, removeAttachmentCount),
    hasSendButton,
  };
}

async function tapNodeCenter(adbBin: string, serial: string, node: UiNode): Promise<void> {
  const cx = Math.round((node.bounds.left + node.bounds.right) / 2);
  const cy = Math.round((node.bounds.top + node.bounds.bottom) / 2);
  await execFileOut(adbBin, ['-s', serial, 'shell', 'input', 'tap', String(cx), String(cy)], 5_000);
}

async function swipeScreen(
  adbBin: string,
  serial: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 280,
): Promise<void> {
  await execFileOut(
    adbBin,
    [
      '-s',
      serial,
      'shell',
      'input',
      'swipe',
      String(Math.round(x1)),
      String(Math.round(y1)),
      String(Math.round(x2)),
      String(Math.round(y2)),
      String(Math.round(durationMs)),
    ],
    6_000,
  );
}

async function ensureBackOnMuseComposer(
  adbBin: string,
  serial: string,
  driver: EmulatorDriver,
  signal?: AbortSignal,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (signal?.aborted) return false;
    try {
      const tree = await driver.dumpTree();
      if (hasMuseComposer(tree)) return true;
    } catch {
      // ignore transient dump errors
    }
    await execFileOut(adbBin, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], 4_000);
    await sleepMs(600, signal);
  }
  try {
    return hasMuseComposer(await driver.dumpTree());
  } catch {
    return false;
  }
}

/**
 * Pushes image attachments into Android MediaStore (`/sdcard/Pictures/muse_bridge/`),
 * scans each file via `scan_file`, opens Muse's native `+ -> Photos` Android Photo Picker,
 * selects the newly pushed image(s), confirms with `Done` (retrying until Photo Picker
 * closes), and waits until Muse finishes uploading the thumbnail(s) into the composer.
 * Guarantees returning to Muse's composer screen even if attachment fails.
 */
export async function attachImagesViaPhotoPicker(
  params: AttachMediaParams,
): Promise<AttachMediaResult> {
  const { serial, driver, attachments, attachButton, signal } = params;
  const imageAtts = attachments
    .filter(
      (a) =>
        a.mimeType.toLowerCase().startsWith('image/') &&
        a.localPath &&
        existsSync(a.localPath),
    )
    .slice(0, 10); // Muse's Photo Picker selectionLimit is 10
  if (imageAtts.length === 0 || signal?.aborted) {
    return { attachedCount: 0, remotePaths: [] };
  }

  const adbBin = resolveAdbBinary();
  await execFileOut(adbBin, ['-s', serial, 'shell', 'mkdir', '-p', REMOTE_PICTURES_DIR], 5_000);

  const remotePaths: string[] = [];
  const stamp = Date.now();
  for (let i = 0; i < imageAtts.length; i++) {
    if (signal?.aborted) break;
    const att = imageAtts[i]!;
    const safeName = sanitizeFilename(att.displayName ?? path.basename(att.localPath));
    const idx = String(i).padStart(2, '0');
    const remotePath = `${REMOTE_PICTURES_DIR}/${stamp}_${idx}_${safeName}`;
    const pushRes = await execFileOut(adbBin, ['-s', serial, 'push', att.localPath, remotePath], 20_000);
    if (pushRes.ok) {
      await execFileOut(adbBin, ['-s', serial, 'shell', 'touch', remotePath], 5_000);
      await execFileOut(
        adbBin,
        [
          '-s',
          serial,
          'shell',
          'content',
          'call',
          '--uri',
          'content://media',
          '--method',
          'scan_file',
          '--arg',
          remotePath,
        ],
        10_000,
      );
      remotePaths.push(remotePath);
    }
  }

  if (remotePaths.length === 0 || signal?.aborted) {
    return { attachedCount: 0, remotePaths: [] };
  }

  // Give MediaProvider's proactive picker sync a beat to publish all newly scanned images.
  await sleepMs(remotePaths.length > 1 ? 650 : 400, signal);
  if (signal?.aborted) return { attachedCount: 0, remotePaths };

  // 0. Dismiss soft keyboard (IME) if open so `+` is anchored at the bottom bar
  //    and tapping `+` cannot cause a mid-gesture layout shift that misses "Photos".
  let liveAttachButton = attachButton;
  if (attachButton.bounds.top < 1800 || (await isSoftKeyboardShown(adbBin, serial))) {
    await execFileOut(adbBin, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], 4_000);
    await sleepMs(450, signal);
    if (signal?.aborted) return { attachedCount: 0, remotePaths };
    try {
      const refreshedTree = await driver.dumpTree();
      const refreshedBtn = findAttachButton(refreshedTree);
      if (refreshedBtn) liveAttachButton = refreshedBtn;
    } catch {
      // keep existing button bounds
    }
  }

  // 1. Open Muse's `+` (Add attachment) popup menu.
  await tapNodeCenter(adbBin, serial, liveAttachButton);
  await sleepMs(650, signal);
  if (signal?.aborted) return { attachedCount: 0, remotePaths };

  // 2. Tap "Photos" in the popup menu (try tree lookup first, fallback to fixed offset above `+`).
  let photosNode: UiNode | null = null;
  try {
    const menuTree = await driver.dumpTree();
    photosNode = findNodeByExactText(menuTree, 'Photos');
  } catch {
    // fall through to offset tap
  }
  if (photosNode) {
    await tapNodeCenter(adbBin, serial, photosNode);
  } else {
    const px = Math.round(liveAttachButton.bounds.left + 172);
    const py = Math.round(liveAttachButton.bounds.top - 333);
    await execFileOut(adbBin, ['-s', serial, 'shell', 'input', 'tap', String(px), String(py)], 5_000);
  }

  // 3. Wait for Android Photo Picker tiles to load.
  let pickerTree: UiNode | null = null;
  let tiles: UiNode[] = [];
  const pickerDeadline = Date.now() + 7_000;
  while (Date.now() < pickerDeadline && !signal?.aborted) {
    await sleepMs(400, signal);
    try {
      pickerTree = await driver.dumpTree();
      tiles = findPhotoPickerTiles(pickerTree);
      if (tiles.length >= remotePaths.length || (tiles.length > 0 && Date.now() > pickerDeadline - 3_500)) {
        break;
      }
    } catch {
      // Tolerate transient a11y-bridge timeout while Photo Picker opens
    }
  }

  if (!pickerTree || tiles.length === 0 || signal?.aborted) {
    await ensureBackOnMuseComposer(adbBin, serial, driver, signal);
    return { attachedCount: 0, remotePaths };
  }

  // 3b. Expand half-sheet Photo Picker to full screen and dismiss the privacy explainer
  //     banner so 9–12+ tiles sit cleanly above the bottom SelectionBar ("Deselect all" / "Done").
  const dragHandle = findNodeByExactDesc(pickerTree, 'Drag handle');
  if (dragHandle && dragHandle.bounds.top > 300) {
    const cx = Math.round((dragHandle.bounds.left + dragHandle.bounds.right) / 2);
    const cy = Math.round((dragHandle.bounds.top + dragHandle.bounds.bottom) / 2);
    await swipeScreen(adbBin, serial, cx, cy, cx, 120, 260);
    await sleepMs(550, signal);
    try {
      pickerTree = await driver.dumpTree();
    } catch {
      // keep previous tree
    }
  }

  const dismissBanner = pickerTree ? findNodeByExactText(pickerTree, 'Dismiss') : null;
  if (dismissBanner && !signal?.aborted) {
    await tapNodeCenter(adbBin, serial, dismissBanner);
    await sleepMs(450, signal);
    try {
      pickerTree = await driver.dumpTree();
    } catch {
      // keep previous tree
    }
  }

  // 4. Iteratively select the newest `targetCount` tiles strictly ABOVE the bottom SelectionBar,
  //    scrolling if needed so we never tap behind "Deselect all" / "Preview" / "Done".
  const targetCount = Math.min(remotePaths.length, 10);
  let selectedCount = pickerTree ? parseSelectedCount(pickerTree) : 0;
  for (let pass = 0; pass < 4 && selectedCount < targetCount && !signal?.aborted; pass++) {
    if (pass > 0) {
      const screenWidth = pickerTree && pickerTree.bounds.right > 0 ? pickerTree.bounds.right : 1080;
      const screenHeight = pickerTree && pickerTree.bounds.bottom > 0 ? pickerTree.bounds.bottom : 2400;
      await swipeScreen(
        adbBin,
        serial,
        Math.round(screenWidth * 0.5),
        Math.round(screenHeight * 0.72),
        Math.round(screenWidth * 0.5),
        Math.round(screenHeight * 0.35),
        320,
      );
      await sleepMs(550, signal);
    }

    try {
      pickerTree = await driver.dumpTree();
    } catch {
      continue;
    }

    selectedCount = parseSelectedCount(pickerTree);
    if (selectedCount >= targetCount) break;

    const safeUnselected = findSafePhotoPickerTiles(pickerTree).filter(
      (t) => !isPhotoTileSelected(t),
    );
    const needed = targetCount - selectedCount;
    const batch = safeUnselected.slice(0, needed);
    if (batch.length === 0) break;

    for (const tile of batch) {
      if (signal?.aborted) break;
      await tapNodeCenter(adbBin, serial, tile);
      await sleepMs(320, signal);
    }

    try {
      pickerTree = await driver.dumpTree();
      selectedCount = parseSelectedCount(pickerTree);
    } catch {
      // will check again in confirm loop
    }
  }

  if (selectedCount === 0 || signal?.aborted) {
    await ensureBackOnMuseComposer(adbBin, serial, driver, signal);
    return { attachedCount: 0, remotePaths };
  }

  // 5. Poll for "Done" / "Add" button and tap until Photo Picker closes cleanly.
  const confirmDeadline = Date.now() + 7_000;
  let pickerClosed = false;
  while (Date.now() < confirmDeadline && !signal?.aborted) {
    try {
      const curTree = await driver.dumpTree();
      if (hasMuseComposer(curTree)) {
        pickerClosed = true;
        break;
      }
      const confirmNode = findPhotoPickerConfirmNode(curTree);
      if (confirmNode) {
        await tapNodeCenter(adbBin, serial, confirmNode);
      }
    } catch {
      // Tolerate transient a11y-bridge timeout while Photo Picker transitions
    }
    await sleepMs(550, signal);
  }

  if (!pickerClosed) {
    await ensureBackOnMuseComposer(adbBin, serial, driver, signal);
    return { attachedCount: 0, remotePaths };
  }

  // 6. Wait for Muse to finish uploading the attached image(s) (View image thumbnails + Send ready).
  //    For multi-image batches, wait until either all expected visible thumbnails are present
  //    or the preview count stabilizes for 1.5s alongside an active Send button.
  const uploadTimeoutMs = Math.max(18_000, selectedCount * 4_500);
  const uploadDeadline = Date.now() + uploadTimeoutMs;
  const expectedVisiblePreviews = Math.min(selectedCount, 4);
  let lastPreviewCount = 0;
  let previewStableSince = 0;
  let uploaded = false;
  while (Date.now() < uploadDeadline && !signal?.aborted) {
    await sleepMs(450, signal);
    try {
      const composerTree = await driver.dumpTree();
      const { previewCount, hasSendButton } = countUploadedAttachmentPreviews(composerTree);
      if (previewCount !== lastPreviewCount) {
        lastPreviewCount = previewCount;
        previewStableSince = Date.now();
      }
      if (
        hasSendButton &&
        previewCount >= 1 &&
        (previewCount >= expectedVisiblePreviews ||
          (previewStableSince > 0 && Date.now() - previewStableSince >= 1_500))
      ) {
        uploaded = true;
        break;
      }
    } catch {
      // Tolerate transient a11y-bridge timeout during thumbnail upload
    }
  }

  return {
    attachedCount: uploaded ? selectedCount : 0,
    remotePaths,
  };
}

export async function cleanupRemoteMediaPaths(
  serial: string,
  remotePaths: string[],
): Promise<void> {
  if (remotePaths.length === 0) return;
  const adbBin = resolveAdbBinary();
  await execFileOut(adbBin, ['-s', serial, 'shell', 'rm', '-f', ...remotePaths], 5_000);
  for (const remotePath of remotePaths) {
    await execFileOut(
      adbBin,
      [
        '-s',
        serial,
        'shell',
        'content',
        'call',
        '--uri',
        'content://media',
        '--method',
        'scan_file',
        '--arg',
        remotePath,
      ],
      8_000,
    );
  }
}
