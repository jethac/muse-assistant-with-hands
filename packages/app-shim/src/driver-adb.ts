import path from 'node:path';
import type {
  DriverMode,
  ScreenState,
  SelectorChain,
  UiBounds,
  UiNode,
} from '@muse-hands/shared';
import {
  AdbClient,
  DEFAULT_MUSE_PACKAGE,
  DEFAULT_REMOTE_ATTACHMENT_DIR,
  KEYCODE_PASTE,
  type AdbOptions,
} from './adb.js';
import type { EmulatorDriver } from './driver.js';
import {
  extractNodeText,
  findNodeByChain,
  getSelectorChain,
  loadSelectorRegistry,
  selectProfile,
  type SelectorRegistry,
} from './selectors.js';

export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
        }
        if (entity.startsWith('#')) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
        }
        return _m;
      }
    }
  });
}

export function parseBounds(raw: string | undefined): UiBounds {
  if (!raw) return { left: 0, top: 0, right: 0, bottom: 0 };
  const m = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(raw);
  if (!m) return { left: 0, top: 0, right: 0, bottom: 0 };
  return {
    left: Number.parseInt(m[1]!, 10),
    top: Number.parseInt(m[2]!, 10),
    right: Number.parseInt(m[3]!, 10),
    bottom: Number.parseInt(m[4]!, 10),
  };
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrText)) !== null) {
    const key = match[1]!;
    const rawVal = match[2] ?? match[3] ?? '';
    attrs[key] = decodeXmlEntities(rawVal);
  }
  return attrs;
}

function makeEmptyRoot(): UiNode {
  return {
    id: 'n_0',
    className: 'android.widget.FrameLayout',
    clickable: false,
    editable: false,
    scrollable: false,
    bounds: { left: 0, top: 0, right: 1080, bottom: 2400 },
    children: [],
  };
}

/**
 * Zero-dependency parser for Android `uiautomator dump` XML output into shared `UiNode` trees.
 */
export function parseUiAutomatorXml(xml: string): UiNode {
  const startIdx = xml.indexOf('<hierarchy');
  const trimmed =
    startIdx >= 0 ? xml.slice(startIdx) : xml.trim();
  const endHierarchyIdx = trimmed.lastIndexOf('</hierarchy>');
  const slice =
    endHierarchyIdx >= 0
      ? trimmed.slice(0, endHierarchyIdx + '</hierarchy>'.length)
      : trimmed;

  const tagRe = /<\/?([a-zA-Z0-9_:-]+)([^>]*?)(\/?)>/g;
  const stack: UiNode[] = [];
  const topLevelNodes: UiNode[] = [];
  let nodeCounter = 0;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(slice)) !== null) {
    const full = match[0];
    const tagName = match[1]!;
    const attrText = match[2] ?? '';
    const selfClosing = match[3] === '/';
    const isClosing = full.startsWith('</');

    if (tagName === 'hierarchy' || tagName.startsWith('?')) {
      continue;
    }

    if (isClosing) {
      if (tagName === 'node' && stack.length > 0) {
        stack.pop();
      }
      continue;
    }

    if (tagName !== 'node') {
      continue;
    }

    const attrs = parseAttributes(attrText);
    const className = attrs.class ?? '';
    const resourceId = attrs['resource-id'] || undefined;
    const text = attrs.text !== undefined && attrs.text !== '' ? attrs.text : undefined;
    const contentDesc =
      attrs['content-desc'] !== undefined && attrs['content-desc'] !== ''
        ? attrs['content-desc']
        : undefined;
    const clickable = attrs.clickable === 'true';
    const scrollable = attrs.scrollable === 'true';
    const editable =
      attrs.editable === 'true' ||
      /EditText|AutoCompleteTextView|MultiAutoCompleteTextView/.test(className);
    const bounds = parseBounds(attrs.bounds);

    const node: UiNode = {
      id: `n_${nodeCounter++}`,
      className,
      resourceId,
      text,
      contentDesc,
      clickable,
      editable,
      scrollable,
      bounds,
      children: [],
    };

    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(node);
    } else {
      topLevelNodes.push(node);
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (topLevelNodes.length === 0) {
    return makeEmptyRoot();
  }
  if (topLevelNodes.length === 1) {
    return topLevelNodes[0]!;
  }

  let maxRight = 0;
  let maxBottom = 0;
  for (const child of topLevelNodes) {
    if (child.bounds.right > maxRight) maxRight = child.bounds.right;
    if (child.bounds.bottom > maxBottom) maxBottom = child.bounds.bottom;
  }

  return {
    id: 'n_root',
    className: 'hierarchy',
    clickable: false,
    editable: false,
    scrollable: false,
    bounds: {
      left: 0,
      top: 0,
      right: maxRight > 0 ? maxRight : 1080,
      bottom: maxBottom > 0 ? maxBottom : 2400,
    },
    children: topLevelNodes,
  };
}

export interface AdbUiAutomatorDriverOptions {
  adb?: AdbClient;
  adbOptions?: AdbOptions;
  selectorRegistry?: SelectorRegistry;
  selectorsPath?: string;
  packageName?: string;
  pollIntervalMs?: number;
  remoteAttachmentDir?: string;
}

function sanitizeRemoteFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `attachment_${Date.now()}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Mode A zero-APK bootstrap driver powered by `adb exec-out uiautomator dump`.
 */
export class AdbUiAutomatorDriver implements EmulatorDriver {
  readonly mode: DriverMode = 'adb-uiautomator';
  private readonly adb: AdbClient;
  private readonly registry: SelectorRegistry;
  private readonly packageName: string;
  private readonly pollIntervalMs: number;
  private readonly remoteAttachmentDir: string;
  private serial = '';
  private cachedVersionCode: number | null = null;

  constructor(options: AdbUiAutomatorDriverOptions = {}) {
    this.adb = options.adb ?? new AdbClient(options.adbOptions);
    this.registry =
      options.selectorRegistry ?? loadSelectorRegistry(options.selectorsPath);
    this.packageName = options.packageName ?? DEFAULT_MUSE_PACKAGE;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.remoteAttachmentDir =
      options.remoteAttachmentDir ?? DEFAULT_REMOTE_ATTACHMENT_DIR;
  }

  async connect(serial: string): Promise<void> {
    this.serial = serial;
    const devices = await this.adb.devices();
    const match = devices.find((d) => d.serial === serial);
    if (!match || match.state !== 'device') {
      throw new Error(
        `ADB target "${serial}" is not online (state: ${match?.state ?? 'missing'})`,
      );
    }
    this.cachedVersionCode = await this.adb.getPackageVersionCode(
      serial,
      this.packageName,
    );
  }

  async disconnect(): Promise<void> {
    this.serial = '';
    this.cachedVersionCode = null;
  }

  private ensureSerial(): string {
    if (!this.serial) {
      throw new Error('AdbUiAutomatorDriver is not connected; call connect(serial) first');
    }
    return this.serial;
  }

  async getForegroundApp(): Promise<{
    packageName: string;
    activity: string;
    versionCode: number | null;
  }> {
    const serial = this.ensureSerial();
    const info = await this.adb.getForegroundApp(serial, this.packageName);
    if (info.versionCode !== null) {
      this.cachedVersionCode = info.versionCode;
    }
    return info;
  }

  async detectScreenState(): Promise<ScreenState> {
    const serial = this.ensureSerial();
    try {
      const devices = await this.adb.devices();
      const target = devices.find((d) => d.serial === serial);
      if (!target || target.state !== 'device') {
        return 'EMULATOR_OFFLINE';
      }
    } catch {
      return 'EMULATOR_OFFLINE';
    }

    const fg = await this.getForegroundApp();
    if (fg.packageName && fg.packageName !== this.packageName) {
      return 'APP_NOT_FOREGROUND';
    }

    let tree: UiNode;
    try {
      tree = await this.dumpTree();
    } catch {
      return 'APP_NOT_FOREGROUND';
    }

    const profile = selectProfile(
      this.registry,
      fg.versionCode ?? this.cachedVersionCode,
    );
    const loginChain = getSelectorChain(profile, 'login_wall');
    if (loginChain.length > 0 && findNodeByChain(tree, loginChain)) {
      return 'LOGIN_REQUIRED';
    }
    const sentinelChain = getSelectorChain(profile, 'sentinel_approval_modal');
    if (sentinelChain.length > 0 && findNodeByChain(tree, sentinelChain)) {
      return 'SENTINEL_PENDING';
    }
    const composerChain = getSelectorChain(profile, 'composer_input');
    if (composerChain.length > 0 && !findNodeByChain(tree, composerChain)) {
      return 'SELECTOR_DRIFT';
    }
    return 'READY';
  }

  async dumpTree(): Promise<UiNode> {
    const serial = this.ensureSerial();
    let xml = '';
    try {
      const buf = await this.adb.execOut(serial, [
        'uiautomator',
        'dump',
        '/dev/tty',
      ]);
      xml = buf.toString('utf8');
    } catch {
      // Fallback below
    }

    if (!xml.includes('<hierarchy')) {
      const remoteDump = '/sdcard/muse_window_dump.xml';
      await this.adb.shell(serial, ['uiautomator', 'dump', remoteDump]);
      xml = await this.adb.shell(serial, ['cat', remoteDump]);
    }

    if (!xml.includes('<hierarchy') && !xml.includes('<node')) {
      throw new Error('uiautomator dump did not return valid XML hierarchy');
    }

    return parseUiAutomatorXml(xml);
  }

  async findNode(chain: SelectorChain): Promise<UiNode | null> {
    const tree = await this.dumpTree();
    return findNodeByChain(tree, chain);
  }

  async click(node: UiNode): Promise<void> {
    const serial = this.ensureSerial();
    const cx = Math.round((node.bounds.left + node.bounds.right) / 2);
    const cy = Math.round((node.bounds.top + node.bounds.bottom) / 2);
    await this.adb.tap(serial, cx, cy);
  }

  async setTextOrPaste(node: UiNode, text: string): Promise<void> {
    const serial = this.ensureSerial();
    await this.click(node);
    await sleep(80);
    const pasted = await this.adb.setClipboard(serial, text);
    if (pasted) {
      await this.adb.keyevent(serial, KEYCODE_PASTE);
      return;
    }
    await this.adb.inputText(serial, text);
  }

  async readClipboard(): Promise<string> {
    const serial = this.ensureSerial();
    return this.adb.readClipboard(serial);
  }

  async watchTextDeltas(
    containerChain: SelectorChain,
    onSnapshot: (text: string) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let lastText = '';
    while (!signal.aborted) {
      try {
        const tree = await this.dumpTree();
        const container =
          containerChain.length > 0
            ? findNodeByChain(tree, containerChain) ?? tree
            : tree;
        const text = extractNodeText(container);
        if (text && text !== lastText) {
          lastText = text;
          onSnapshot(text);
        }
      } catch {
        // Ignore transient uiautomator contention during polling
      }
      if (signal.aborted) break;
      await sleep(this.pollIntervalMs, signal);
    }
  }

  async pushAttachment(localPath: string, remoteFilename: string): Promise<string> {
    const serial = this.ensureSerial();
    await this.adb.ensureRemoteDir(serial, this.remoteAttachmentDir);
    const safeName = sanitizeRemoteFilename(remoteFilename);
    const remotePath = `${this.remoteAttachmentDir}/${safeName}`;
    await this.adb.push(serial, localPath, remotePath);
    return remotePath;
  }

  async pullFile(remotePath: string, localPath: string): Promise<void> {
    const serial = this.ensureSerial();
    await this.adb.pull(serial, remotePath, localPath);
  }

  async screenshot(): Promise<Buffer> {
    const serial = this.ensureSerial();
    return this.adb.screencap(serial);
  }
}
