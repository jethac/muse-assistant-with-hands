import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  makeAnchorTag,
  type CapturedVoiceClip,
  type CreateSessionRequest,
  type CreateSessionResponse,
  type ScreenState,
  type ShimHealth,
  type SubmitTurnRequest,
  type TurnStreamEvent,
  type UiNode,
} from '@muse-hands/shared';
import { AdbClient, DEFAULT_MUSE_PACKAGE, type ScrcpyLaunchResult } from './adb.js';
import type { EmulatorDriver } from './driver.js';
import {
  extractNodeText,
  findAllNodesByChain,
  findNodeByChain,
  findNodesByChain,
  getSelectorChain,
  loadSelectorRegistry,
  selectProfile,
  type SelectorProfile,
  type SelectorRegistry,
} from './selectors.js';
import {
  captureVoiceClipWithScrcpy,
  DEFAULT_VOICE_MAX_DURATION_SEC,
  extractAudioWidgetInfo,
  resolveDefaultVoiceDir,
  type DetectedAudioWidget,
  type VoiceCaptureFn,
} from './voice-capture.js';
import {
  longPressCopyViaAdb,
  type LongPressCopyFn,
} from './longpress-copy.js';
import {
  attachImagesViaPhotoPicker,
  cleanupRemoteMediaPaths,
  type AttachMediaFn,
} from './media-attach.js';

export const DEFAULT_LARGE_PAYLOAD_BYTES = 64 * 1024;

export interface MuseSession {
  sessionId: string;
  museAnchorTag: string;
  title?: string;
  createdAt: string;
  lastUsedAt: string;
  turnCount: number;
  lastDeliveredAssistantTexts?: string[];
}

export interface SelectorCheckResult {
  selector: string;
  matched: boolean;
  nodeId?: string;
  className?: string;
  resourceId?: string;
  textPreview?: string;
}

export interface InspectResult {
  serial: string;
  driverMode: EmulatorDriver['mode'];
  screenState: ScreenState;
  packageName: string;
  activity: string;
  versionCode: number | null;
  profileId: string;
  selectorChecks: SelectorCheckResult[];
  tree: UiNode;
  screenshotBase64?: string;
}

export interface ShimEngineOptions {
  driver: EmulatorDriver;
  serial?: string;
  selectorRegistry?: SelectorRegistry;
  selectorsPath?: string;
  adb?: AdbClient;
  largePayloadBytes?: number;
  stabilizeMs?: number;
  pollIntervalMs?: number;
  submitTimeoutMs?: number;
  emptyResponseTimeoutMs?: number;
  turnTimeoutMs?: number;
  humanPollIntervalMs?: number;
  humanTimeoutMs?: number;
  copySettleMs?: number;
  autoLaunchScrcpy?: boolean;
  launchScrcpyFn?: (serial: string) => Promise<ScrcpyLaunchResult> | ScrcpyLaunchResult;
  foregroundAppFn?: (serial: string) => Promise<void>;
  captureVoiceClips?: boolean;
  voiceOutputDir?: string;
  voiceMaxDurationSec?: number;
  captureVoiceClipFn?: VoiceCaptureFn;
  longPressCopyEnabled?: boolean;
  longPressCopyFn?: LongPressCopyFn;
  attachMediaEnabled?: boolean;
  attachMediaFn?: AttachMediaFn;
  tempDir?: string;
}

interface QueuedWaiter {
  sessionId: string;
  signal: AbortSignal;
  resolve: () => void;
  reject: (err: Error) => void;
}

class CancelledError extends Error {
  constructor(message = 'Turn cancelled') {
    super(message);
    this.name = 'CancelledError';
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Unknown session: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

interface AssistantBubbleBaseline {
  count: number;
  audioCount: number;
  texts: string[];
  textSet: Set<string>;
  textCounts: Map<string, number>;
  userCount: number;
  lastUserText: string;
}

const CHAT_CONTENT_RESOURCE_IDS = new Set([
  'hatch-message-user',
  'hatch-message-assistant',
  'hatch-message-assistant-latest',
  'hatch-message-input',
]);

/**
 * Clone a UI tree omitting chat message/composer subtrees so login/Sentinel
 * modal detectors never false-positive on user prompts or assistant prose.
 */
function stripChatContentSubtrees(node: UiNode): UiNode | null {
  if (node.resourceId && CHAT_CONTENT_RESOURCE_IDS.has(node.resourceId)) {
    return null;
  }
  const children: UiNode[] = [];
  for (const child of node.children) {
    const pruned = stripChatContentSubtrees(child);
    if (pruned) children.push(pruned);
  }
  return { ...node, children };
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeAssistantText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

function stripMarkdownMarkers(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Returns true when an `assistant_bubble_last` (`hatch-message-assistant*`) subtree
 * is a non-prose accessory widget that Muse appends beneath a reply — such as a
 * voice-note audio player ("Play" + "Audio progress" + "0:30") or an interactive
 * quick-reply / poll card (`RadioButton` choices).
 */
export function isNonProseAssistantWidget(node: UiNode): boolean {
  let hasRadioButton = false;
  let hasAudioProgress = false;
  let hasPlayPauseButton = false;

  const visit = (n: UiNode): void => {
    const cls = n.className ?? '';
    const desc = (n.contentDesc ?? '').trim();
    if (/RadioButton$/i.test(cls)) {
      hasRadioButton = true;
    }
    if (/(ProgressBar|SeekBar)$/i.test(cls) && /audio/i.test(desc)) {
      hasAudioProgress = true;
    }
    if (/Button$/i.test(cls) && /^(play|pause)$/i.test(desc)) {
      hasPlayPauseButton = true;
    }
    for (const child of n.children) {
      visit(child);
    }
  };
  visit(node);

  if (hasRadioButton || hasAudioProgress) {
    return true;
  }
  if (hasPlayPauseButton) {
    const txt = normalizeAssistantText(extractNodeText(node));
    if (!txt || /^\d+:\d{2}(:\d{2})?$/.test(txt)) {
      return true;
    }
  }
  return false;
}

function matchesSubmittedPromptText(observedUserText: string, composerText: string): boolean {
  const obs = normalizeAssistantText(observedUserText);
  const comp = normalizeAssistantText(composerText);
  if (!obs || !comp) return false;
  if (obs === comp) return true;
  if (obs.length >= 8 && comp.startsWith(obs)) return true;
  if (comp.length >= 8 && obs.startsWith(comp.slice(0, Math.min(comp.length, 64)))) return true;

  // Compare after stripping Markdown syntax (# headings, bullets, emphasis, extra whitespace)
  // because Muse renders user Markdown in `hatch-message-user`.
  const obsPlain = stripMarkdownMarkers(obs);
  const compPlain = stripMarkdownMarkers(comp);
  if (!obsPlain || !compPlain) return false;
  if (obsPlain === compPlain) return true;
  if (obsPlain.length >= 8 && compPlain.startsWith(obsPlain)) return true;
  if (
    compPlain.length >= 8 &&
    obsPlain.startsWith(compPlain.slice(0, Math.min(compPlain.length, 64)))
  ) {
    return true;
  }

  const obsLines = obs
    .split('\n')
    .map((l) => stripMarkdownMarkers(l))
    .filter((l) => l.length >= 16);
  if (obsLines.length > 0) {
    const first = obsLines[0]!;
    const last = obsLines[obsLines.length - 1]!;
    if (compPlain.includes(first) || compPlain.includes(last)) {
      return true;
    }
  }
  return false;
}

function buildPreOrderRanges(root: UiNode): Map<UiNode, { start: number; end: number }> {
  const ranges = new Map<UiNode, { start: number; end: number }>();
  let cursor = 0;
  const visit = (node: UiNode): void => {
    const start = cursor++;
    for (const child of node.children) {
      visit(child);
    }
    ranges.set(node, { start, end: cursor - 1 });
  };
  visit(root);
  return ranges;
}

export function computeDelta(prev: string, next: string): string {
  if (!next) return '';
  if (!prev) return next;
  if (next === prev) return '';
  if (next.startsWith(prev)) {
    return next.slice(prev.length);
  }
  // If next shrank or reset to a shorter/equal prefix during UI re-layout, never emit duplicate text.
  if (prev.startsWith(next)) {
    return '';
  }
  // Find common prefix if the tree slightly re-rendered formatting near the tail.
  let i = 0;
  const max = Math.min(prev.length, next.length);
  while (i < max && prev.charCodeAt(i) === next.charCodeAt(i)) i++;
  if (i > 0 && (prev.length - i <= 8 || i >= Math.floor(prev.length * 0.8))) {
    return next.slice(i);
  }

  // Handle mid-stream Markdown re-rendering (e.g. Muse turns `*italic...` into styled `italic...`
  // when the closing `*` arrives, removing leading/inline `*`, `_`, `#`, or `` ` `` markers).
  // Locate the trailing anchor of `prev` inside `next` so only truly new suffix tokens are emitted.
  const prevTrimmed = prev.replace(/[*_~`]+$/g, '');
  const anchorLen = Math.min(32, prevTrimmed.length);
  if (anchorLen >= 8) {
    const anchor = prevTrimmed.slice(-anchorLen);
    const matchIdx = next.lastIndexOf(anchor);
    if (matchIdx !== -1) {
      const endIdx = matchIdx + anchor.length;
      if (endIdx < next.length) {
        return next.slice(endIdx);
      }
      return '';
    }
  }

  // Short-string fallback when Markdown stripping removes leading markers (e.g. `*Hi` -> `Hi there!`).
  const prevPlain = stripMarkdownMarkers(prev);
  const nextPlain = stripMarkdownMarkers(next);
  if (prevPlain.length >= 2 && nextPlain.startsWith(prevPlain) && nextPlain.length > prevPlain.length) {
    return nextPlain.slice(prevPlain.length);
  }

  return '';
}

function sliceUtf8ToMaxBytes(text: string, maxBytes: number, fromEnd = false): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = Array.from(text);
  if (!fromEnd) {
    let bytes = 0;
    let end = 0;
    for (const ch of chars) {
      const b = Buffer.byteLength(ch, 'utf8');
      if (bytes + b > maxBytes) break;
      bytes += b;
      end += ch.length;
    }
    return text.slice(0, end);
  }
  let bytes = 0;
  let start = text.length;
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    bytes += b;
    start -= ch.length;
  }
  return text.slice(start);
}

export function truncatePayloadToByteBudget(fullText: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(fullText, 'utf8') <= maxBytes) return fullText;

  const probeMarker = `\n\n[TRUNCATED: ${fullText.length} chars omitted]\n\n`;
  const probeMarkerBytes = Buffer.byteLength(probeMarker, 'utf8');
  if (maxBytes <= probeMarkerBytes + 32) {
    return sliceUtf8ToMaxBytes(fullText, maxBytes, false);
  }

  const contentBudget = maxBytes - probeMarkerBytes;
  const headBudget = Math.floor(contentBudget * 0.6);
  const tailBudget = contentBudget - headBudget;

  const head = sliceUtf8ToMaxBytes(fullText, headBudget, false);
  const remaining = fullText.slice(head.length);
  const tail = sliceUtf8ToMaxBytes(remaining, tailBudget, true);
  const omittedChars = Math.max(0, fullText.length - head.length - tail.length);

  if (omittedChars === 0) {
    return fullText;
  }

  const marker = `\n\n[TRUNCATED: ${omittedChars} chars omitted]\n\n`;
  const candidate = `${head}${marker}${tail}`;
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
    return candidate;
  }
  return sliceUtf8ToMaxBytes(candidate, maxBytes, false);
}

export function isLikelyIncompleteStreamSnapshot(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return true;

  // Unclosed <hands_call ...> block
  const lastOpenCall = trimmed.toLowerCase().lastIndexOf('<hands_call');
  const lastCloseCall = trimmed.toLowerCase().lastIndexOf('</hands_call>');
  if (lastOpenCall !== -1 && lastOpenCall > lastCloseCall) {
    return true;
  }

  // Unclosed markdown code fence (``` count is odd)
  const fenceMatches = trimmed.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return true;
  }

  // Mid-sentence / mid-word cutoff (ends on an ASCII letter/comma without terminal punctuation)
  // Ignore short one-word/code replies like "READY_OK" or "TURN1_OK".
  if (trimmed.length >= 24 && /[a-z,]$/i.test(trimmed) && !/^[A-Z0-9_]+$/.test(trimmed)) {
    return true;
  }

  return false;
}

export function effectiveStabilizeWindowMs(text: string, baseStabilizeMs: number): number {
  if (baseStabilizeMs < 500) return baseStabilizeMs;
  if (isLikelyIncompleteStreamSnapshot(text)) {
    return Math.max(baseStabilizeMs * 2, 5_000);
  }
  return baseStabilizeMs;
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

function mergeSignals(a: AbortSignal, b?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  if (!b) return { signal: a, cleanup: () => {} };
  const ctrl = new AbortController();
  const onAbort = (): void => ctrl.abort();
  if (a.aborted || b.aborted) {
    ctrl.abort();
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  a.addEventListener('abort', onAbort, { once: true });
  b.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    cleanup: () => {
      a.removeEventListener('abort', onAbort);
      b.removeEventListener('abort', onAbort);
    },
  };
}

export class ShimEngine {
  readonly driver: EmulatorDriver;
  readonly serial: string;
  private readonly registry: SelectorRegistry;
  private readonly largePayloadBytes: number;
  private readonly stabilizeMs: number;
  private readonly pollIntervalMs: number;
  private readonly submitTimeoutMs: number;
  private readonly emptyResponseTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly humanPollIntervalMs: number;
  private readonly humanTimeoutMs: number;
  private readonly copySettleMs: number;
  private readonly autoLaunchScrcpy: boolean;
  private readonly launchScrcpyFn: (
    serial: string,
  ) => Promise<ScrcpyLaunchResult> | ScrcpyLaunchResult;
  private readonly foregroundAppFn: (serial: string) => Promise<void>;
  private readonly captureVoiceClips: boolean;
  private readonly voiceOutputDir: string;
  private readonly voiceMaxDurationSec: number;
  private readonly captureVoiceClipFn: VoiceCaptureFn;
  private readonly longPressCopyEnabled: boolean;
  private readonly longPressCopyFn: LongPressCopyFn;
  private readonly attachMediaEnabled: boolean;
  private readonly attachMediaFn: AttachMediaFn;
  private readonly tempDir?: string;

  private readonly sessions = new Map<string, MuseSession>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly queue: QueuedWaiter[] = [];
  private screenLocked = false;
  private activeSessionId: string | null = null;
  private lastBoundSessionId: string | null = null;
  private globalTurnCounter = 0;

  constructor(options: ShimEngineOptions) {
    this.driver = options.driver;
    this.serial = options.serial ?? 'emulator-5554';
    this.registry =
      options.selectorRegistry ?? loadSelectorRegistry(options.selectorsPath);
    this.largePayloadBytes = options.largePayloadBytes ?? DEFAULT_LARGE_PAYLOAD_BYTES;
    const envStabilizeMs = Number.parseInt(process.env.MUSE_SHIM_STABILIZE_MS ?? '', 10);
    this.stabilizeMs =
      options.stabilizeMs ??
      (Number.isFinite(envStabilizeMs) && envStabilizeMs > 0 ? envStabilizeMs : 2_500);
    this.pollIntervalMs = options.pollIntervalMs ?? 150;
    this.submitTimeoutMs = options.submitTimeoutMs ?? 12_000;
    this.emptyResponseTimeoutMs = options.emptyResponseTimeoutMs ?? 20_000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 180_000;
    this.humanPollIntervalMs = options.humanPollIntervalMs ?? 1_000;
    this.humanTimeoutMs = options.humanTimeoutMs ?? 300_000;
    this.copySettleMs = options.copySettleMs ?? 60;
    this.autoLaunchScrcpy = options.autoLaunchScrcpy ?? true;
    const adb = options.adb ?? new AdbClient();
    this.launchScrcpyFn =
      options.launchScrcpyFn ?? ((s) => adb.launchScrcpy(s));
    this.foregroundAppFn =
      options.foregroundAppFn ??
      (async (s) => {
        await adb.shell(s, ['am', 'start', '-n', `${DEFAULT_MUSE_PACKAGE}/.main.AuraMainActivity`]);
      });
    this.captureVoiceClips =
      options.captureVoiceClips ?? process.env.MUSE_CAPTURE_VOICE !== '0';
    this.voiceOutputDir = options.voiceOutputDir ?? resolveDefaultVoiceDir();
    const envMaxVoiceSec = Number.parseInt(process.env.MUSE_VOICE_MAX_SEC ?? '', 10);
    this.voiceMaxDurationSec =
      options.voiceMaxDurationSec ??
      (Number.isFinite(envMaxVoiceSec) && envMaxVoiceSec > 0
        ? envMaxVoiceSec
        : DEFAULT_VOICE_MAX_DURATION_SEC);
    this.captureVoiceClipFn =
      options.captureVoiceClipFn ?? captureVoiceClipWithScrcpy;
    this.longPressCopyEnabled =
      options.longPressCopyEnabled ?? Boolean(options.longPressCopyFn);
    this.longPressCopyFn = options.longPressCopyFn ?? longPressCopyViaAdb;
    this.attachMediaEnabled =
      options.attachMediaEnabled ?? Boolean(options.attachMediaFn);
    this.attachMediaFn = options.attachMediaFn ?? attachImagesViaPhotoPicker;
    this.tempDir = options.tempDir;
  }

  getSession(sessionId: string): MuseSession | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): MuseSession[] {
    return [...this.sessions.values()];
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  async getHealth(): Promise<ShimHealth> {
    let screenState: ScreenState = 'EMULATOR_OFFLINE';
    let appVersionCode: number | null = null;
    try {
      const fg = await this.driver.getForegroundApp();
      appVersionCode = fg.versionCode;
      screenState = await this.driver.detectScreenState();
    } catch {
      screenState = 'EMULATOR_OFFLINE';
    }

    return {
      ok: screenState === 'READY',
      serial: this.serial,
      driverMode: this.driver.mode,
      packageName: DEFAULT_MUSE_PACKAGE,
      appVersionCode,
      screenState,
      activeSessionId: this.activeSessionId,
      queueDepth: this.queue.length,
    };
  }

  async createSession(req: CreateSessionRequest): Promise<CreateSessionResponse> {
    const existing = this.sessions.get(req.sessionId);
    if (existing) {
      return {
        sessionId: existing.sessionId,
        museAnchorTag: existing.museAnchorTag,
        createdAt: existing.createdAt,
      };
    }

    const now = new Date().toISOString();
    const session: MuseSession = {
      sessionId: req.sessionId,
      museAnchorTag: makeAnchorTag(req.sessionId),
      title: req.title,
      createdAt: now,
      lastUsedAt: now,
      turnCount: 0,
      lastDeliveredAssistantTexts: [],
    };
    this.sessions.set(session.sessionId, session);

    return {
      sessionId: session.sessionId,
      museAnchorTag: session.museAnchorTag,
      createdAt: session.createdAt,
    };
  }

  private async getActiveProfile(): Promise<{
    profile: SelectorProfile;
    versionCode: number | null;
    packageName: string;
    activity: string;
  }> {
    let packageName = '';
    let activity = '';
    let versionCode: number | null = null;
    try {
      const fg = await this.driver.getForegroundApp();
      packageName = fg.packageName;
      activity = fg.activity;
      versionCode = fg.versionCode;
    } catch {
      // Fallback to version 0 profile
    }
    return {
      profile: selectProfile(this.registry, versionCode),
      versionCode,
      packageName,
      activity,
    };
  }

  private async acquireMutex(
    sessionId: string,
    signal: AbortSignal,
    emit: (event: TurnStreamEvent) => void,
  ): Promise<void> {
    if (!this.screenLocked) {
      this.screenLocked = true;
      this.activeSessionId = sessionId;
      return;
    }

    const position = this.queue.length + 1;
    emit({ type: 'turn.queued', position });

    await new Promise<void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        sessionId,
        signal,
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          this.activeSessionId = sessionId;
          resolve();
        },
        reject: (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };

      const onAbort = (): void => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        reject(new CancelledError('Turn cancelled while queued'));
      };

      if (signal.aborted) {
        reject(new CancelledError('Turn cancelled while queued'));
        return;
      }

      signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaseMutex(): void {
    this.activeSessionId = null;
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal.aborted) {
        next.reject(new CancelledError('Turn cancelled while queued'));
        continue;
      }
      // Keep screenLocked = true and transfer ownership straight to next waiter.
      next.resolve();
      return;
    }
    this.screenLocked = false;
  }

  async cancelTurn(sessionId: string): Promise<{ cancelled: boolean }> {
    const controller = this.activeControllers.get(sessionId);
    let cancelled = false;
    if (controller && !controller.signal.aborted) {
      controller.abort();
      cancelled = true;
    }

    // Best-effort tap on stop_button if this session currently owns the screen.
    if (this.activeSessionId === sessionId) {
      try {
        const { profile } = await this.getActiveProfile();
        const tree = await this.driver.dumpTree();
        const stopBtn = findNodeByChain(
          tree,
          getSelectorChain(profile, 'stop_button'),
        );
        if (stopBtn) {
          await this.driver.click(stopBtn);
          cancelled = true;
        }
      } catch {
        // Ignore UI errors during cancellation
      }
    }

    return { cancelled };
  }

  async launchHumanView(): Promise<ScrcpyLaunchResult> {
    return this.launchScrcpyFn(this.serial);
  }

  async inspect(options: { screenshot?: boolean } = {}): Promise<InspectResult> {
    const { profile, versionCode, packageName, activity } =
      await this.getActiveProfile();
    const screenState = await this.driver.detectScreenState();
    const tree = await this.driver.dumpTree();

    const chromeTree = stripChatContentSubtrees(tree);
    const selectorChecks: SelectorCheckResult[] = Object.entries(
      profile.selectors,
    ).map(([selector, chain]) => {
      const targetTree =
        selector === 'login_wall' || selector === 'sentinel_approval_modal'
          ? chromeTree
          : tree;
      const node = targetTree ? findNodeByChain(targetTree, chain) : null;
      if (!node) return { selector, matched: false };
      return {
        selector,
        matched: true,
        nodeId: node.id,
        className: node.className,
        resourceId: node.resourceId,
        textPreview: (node.text ?? node.contentDesc ?? '').slice(0, 80) || undefined,
      };
    });

    let screenshotBase64: string | undefined;
    if (options.screenshot) {
      const buf = await this.driver.screenshot();
      screenshotBase64 = buf.toString('base64');
    }

    return {
      serial: this.serial,
      driverMode: this.driver.mode,
      screenState,
      packageName,
      activity,
      versionCode,
      profileId: profile.id,
      selectorChecks,
      tree,
      screenshotBase64,
    };
  }

  private async waitForHumanIfNeeded(
    emit: (event: TurnStreamEvent) => void,
    signal: AbortSignal,
    initialState?: ScreenState,
  ): Promise<ScreenState> {
    let state = initialState ?? (await this.driver.detectScreenState());
    if (state !== 'LOGIN_REQUIRED' && state !== 'SENTINEL_PENDING') {
      return state;
    }

    let scrcpyLaunched = false;
    if (this.autoLaunchScrcpy) {
      try {
        const res = await this.launchScrcpyFn(this.serial);
        scrcpyLaunched = res.launched;
      } catch {
        scrcpyLaunched = false;
      }
    }

    emit({
      type: 'turn.human_required',
      reason: state,
      message:
        state === 'LOGIN_REQUIRED'
          ? 'Muse requires interactive login or 2FA in the emulator window.'
          : 'Muse Sentinel approval modal requires explicit human confirmation.',
      scrcpyLaunched,
    });

    const deadline = Date.now() + this.humanTimeoutMs;
    while (Date.now() < deadline) {
      if (signal.aborted) throw new CancelledError();
      await sleep(this.humanPollIntervalMs, signal);
      if (signal.aborted) throw new CancelledError();
      state = await this.driver.detectScreenState();
      if (state !== 'LOGIN_REQUIRED' && state !== 'SENTINEL_PENDING') {
        return state;
      }
    }

    throw new Error(`Timed out waiting for human action (${state})`);
  }

  /**
   * Detects any proactive / background-subagent assistant bubbles that Muse posted
   * after this session's last delivered reply (while T3 Code was idle between turns).
   */
  extractUnseenProactiveMessages(
    tree: UiNode,
    profile: SelectorProfile,
    session: MuseSession,
  ): string[] {
    const delivered = session.lastDeliveredAssistantTexts ?? [];
    if (delivered.length === 0) return [];

    const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
    if (bubbleChain.length === 0) return [];
    const proseNodes = findAllNodesByChain(tree, bubbleChain).filter(
      (n) => !isNonProseAssistantWidget(n),
    );
    const visibleTexts = proseNodes
      .map((n) => normalizeAssistantText(extractNodeText(n)))
      .filter((t) => t.length > 0);
    if (visibleTexts.length === 0) return [];

    const deliveredSet = new Set(delivered);
    const lastDelivered = delivered[delivered.length - 1]!;

    // If the last delivered bubble is still visible in the chat viewport, any prose bubble(s)
    // appearing strictly below it are guaranteed unseen proactive/async Muse turns.
    const anchorIdx = visibleTexts.lastIndexOf(lastDelivered);
    if (anchorIdx !== -1) {
      return visibleTexts
        .slice(anchorIdx + 1)
        .filter((t) => !deliveredSet.has(t));
    }

    // If the last delivered bubble scrolled offscreen (e.g. a long proactive Document update
    // card pushed older messages out of the viewport), check whether the bottommost bubble
    // is a brand-new assistant message with no newer user bubble below it.
    const bottomText = visibleTexts[visibleTexts.length - 1]!;
    if (!deliveredSet.has(bottomText)) {
      const userChain = getSelectorChain(profile, 'user_bubble_last');
      const userNodes = userChain.length > 0 ? findAllNodesByChain(tree, userChain) : [];
      if (userNodes.length === 0) {
        return visibleTexts.filter((t) => !deliveredSet.has(t));
      }
      const ranges = buildPreOrderRanges(tree);
      const lastUserEnd = ranges.get(userNodes[userNodes.length - 1]!)?.end ?? -1;
      const afterLastUser = proseNodes
        .filter((n) => (ranges.get(n)?.start ?? -1) > lastUserEnd)
        .map((n) => normalizeAssistantText(extractNodeText(n)))
        .filter((t) => t.length > 0 && !deliveredSet.has(t));
      if (afterLastUser.length > 0) {
        return afterLastUser;
      }
    }

    return [];
  }

  async getUnseenMessages(sessionId: string): Promise<{
    sessionId: string;
    messages: string[];
  }> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    const { profile } = await this.getActiveProfile();
    const tree = await this.driver.dumpTree();
    const messages = this.extractUnseenProactiveMessages(tree, profile, session);
    return { sessionId, messages };
  }

  private captureBubbleBaseline(
    tree: UiNode,
    profile: SelectorProfile,
  ): AssistantBubbleBaseline {
    const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
    const allNodes = bubbleChain.length > 0 ? findAllNodesByChain(tree, bubbleChain) : [];
    const nodes = allNodes.filter((n) => !isNonProseAssistantWidget(n));
    const audioCount = allNodes.filter((n) => extractAudioWidgetInfo(n) !== null).length;
    const texts = nodes.map((n) => normalizeAssistantText(extractNodeText(n)));
    const textSet = new Set<string>();
    const textCounts = new Map<string, number>();
    for (const t of texts) {
      if (!t) continue;
      textSet.add(t);
      textCounts.set(t, (textCounts.get(t) ?? 0) + 1);
    }

    const userChain = getSelectorChain(profile, 'user_bubble_last');
    const userNodes = userChain.length > 0 ? findAllNodesByChain(tree, userChain) : [];
    const lastUserNode = userNodes.length > 0 ? userNodes[userNodes.length - 1]! : null;
    const lastUserText = lastUserNode ? normalizeAssistantText(extractNodeText(lastUserNode)) : '';

    return {
      count: nodes.length,
      audioCount,
      texts,
      textSet,
      textCounts,
      userCount: userNodes.length,
      lastUserText,
    };
  }

  private extractNewAudioWidgets(
    tree: UiNode,
    profile: SelectorProfile,
    baseline: AssistantBubbleBaseline,
    composerText = '',
  ): DetectedAudioWidget[] {
    const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
    if (bubbleChain.length === 0) return [];
    const allNodes = findAllNodesByChain(tree, bubbleChain);
    const audioWidgets = allNodes
      .map((n) => extractAudioWidgetInfo(n))
      .filter((w): w is DetectedAudioWidget => w !== null);
    if (audioWidgets.length === 0) return [];

    const userChain = getSelectorChain(profile, 'user_bubble_last');
    const userNodes = userChain.length > 0 ? findAllNodesByChain(tree, userChain) : [];
    if (userNodes.length > 0) {
      const lastUserNode = userNodes[userNodes.length - 1]!;
      const lastUserText = normalizeAssistantText(extractNodeText(lastUserNode));
      const isNewUserBubble =
        userNodes.length > baseline.userCount ||
        (lastUserText.length > 0 &&
          lastUserText !== baseline.lastUserText &&
          matchesSubmittedPromptText(lastUserText, composerText));
      if (isNewUserBubble) {
        const ranges = buildPreOrderRanges(tree);
        const userEnd = ranges.get(lastUserNode)?.end ?? -1;
        return audioWidgets.filter((w) => (ranges.get(w.node)?.start ?? -1) > userEnd);
      }
    }

    if (audioWidgets.length > baseline.audioCount) {
      return audioWidgets.slice(baseline.audioCount);
    }
    return [];
  }

  private extractNewAssistantText(
    tree: UiNode,
    profile: SelectorProfile,
    baseline: AssistantBubbleBaseline,
    composerText = '',
  ): { text: string; sawNewBubbleNode: boolean; hasBubbleNode: boolean } {
    const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
    if (bubbleChain.length > 0) {
      const allNodes = findAllNodesByChain(tree, bubbleChain);
      const nodes = allNodes.filter((n) => !isNonProseAssistantWidget(n));
      if (nodes.length === 0) {
        return { text: '', sawNewBubbleNode: false, hasBubbleNode: allNodes.length > 0 };
      }

      // If user_bubble_last is present and identifies a newly submitted user prompt,
      // any assistant prose bubble(s) appearing after that user bubble in pre-order tree order
      // belong to the new reply—even if Muse also appends voice-note or quick-reply cards below.
      const userChain = getSelectorChain(profile, 'user_bubble_last');
      const userNodes = userChain.length > 0 ? findAllNodesByChain(tree, userChain) : [];
      if (userNodes.length > 0) {
        const lastUserNode = userNodes[userNodes.length - 1]!;
        const lastUserText = normalizeAssistantText(extractNodeText(lastUserNode));
        const isNewUserBubble =
          userNodes.length > baseline.userCount ||
          (lastUserText.length > 0 &&
            lastUserText !== baseline.lastUserText &&
            matchesSubmittedPromptText(lastUserText, composerText));

        if (isNewUserBubble) {
          const ranges = buildPreOrderRanges(tree);
          const userEnd = ranges.get(lastUserNode)?.end ?? -1;
          const afterUserNodes = nodes.filter(
            (n) => (ranges.get(n)?.start ?? -1) > userEnd,
          );
          if (afterUserNodes.length === 0) {
            return { text: '', sawNewBubbleNode: false, hasBubbleNode: true };
          }
          const afterTexts = afterUserNodes
            .map((n) => normalizeAssistantText(extractNodeText(n)))
            .filter((t) => t.length > 0);
          const combinedAfterText = afterTexts.join('\n\n');
          return {
            text: combinedAfterText,
            sawNewBubbleNode: true,
            hasBubbleNode: true,
          };
        }
      }

      const texts = nodes.map((n) => normalizeAssistantText(extractNodeText(n)));

      if (nodes.length > baseline.count) {
        const newSlice = texts.slice(baseline.count).filter((t) => t.length > 0);
        if (newSlice.length === 0) {
          return { text: '', sawNewBubbleNode: true, hasBubbleNode: true };
        }
        const candidate = newSlice.join('\n\n');
        if (newSlice.length === 1 && baseline.textSet.has(candidate)) {
          // Guard against an older offscreen bubble scrolling back into view above the baseline bubble.
          const currentCount = texts.filter((t) => t === candidate).length;
          const baseCount = baseline.textCounts.get(candidate) ?? 0;
          if (currentCount <= baseCount) {
            return { text: '', sawNewBubbleNode: false, hasBubbleNode: true };
          }
        }
        return { text: candidate, sawNewBubbleNode: true, hasBubbleNode: true };
      }

      // Same or fewer visible bubbles (in-place mock update or older bubbles scrolled offscreen).
      const lastText = texts[texts.length - 1] ?? '';
      if (!lastText) {
        return { text: '', sawNewBubbleNode: false, hasBubbleNode: true };
      }
      if (baseline.textSet.has(lastText)) {
        const currentCount = texts.filter((t) => t === lastText).length;
        const baseCount = baseline.textCounts.get(lastText) ?? 0;
        if (currentCount <= baseCount) {
          return { text: '', sawNewBubbleNode: false, hasBubbleNode: true };
        }
      }
      return { text: lastText, sawNewBubbleNode: true, hasBubbleNode: true };
    }

    // Fallback only when the profile defines no assistant_bubble_last selector.
    const listChain = getSelectorChain(profile, 'message_list');
    if (listChain.length > 0) {
      const list = findNodeByChain(tree, listChain);
      if (list) {
        const txt = normalizeAssistantText(extractNodeText(list));
        if (txt && !baseline.textSet.has(txt)) {
          return { text: txt, sawNewBubbleNode: false, hasBubbleNode: false };
        }
      }
    }
    return { text: '', sawNewBubbleNode: false, hasBubbleNode: false };
  }

  private extractNewProseNodes(
    tree: UiNode,
    profile: SelectorProfile,
    baseline: AssistantBubbleBaseline,
    composerText = '',
  ): UiNode[] {
    const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
    if (bubbleChain.length === 0) return [];
    const nodes = findAllNodesByChain(tree, bubbleChain).filter(
      (n) => !isNonProseAssistantWidget(n),
    );
    if (nodes.length === 0) return [];

    const userChain = getSelectorChain(profile, 'user_bubble_last');
    const userNodes = userChain.length > 0 ? findAllNodesByChain(tree, userChain) : [];
    if (userNodes.length > 0) {
      const lastUserNode = userNodes[userNodes.length - 1]!;
      const lastUserText = normalizeAssistantText(extractNodeText(lastUserNode));
      const isNewUserBubble =
        userNodes.length > baseline.userCount ||
        (lastUserText.length > 0 &&
          lastUserText !== baseline.lastUserText &&
          matchesSubmittedPromptText(lastUserText, composerText));
      if (isNewUserBubble) {
        const ranges = buildPreOrderRanges(tree);
        const userEnd = ranges.get(lastUserNode)?.end ?? -1;
        return nodes.filter((n) => (ranges.get(n)?.start ?? -1) > userEnd);
      }
    }

    if (nodes.length > baseline.count) {
      return nodes.slice(baseline.count);
    }
    return [nodes[nodes.length - 1]!];
  }

  private async captureFinalText(params: {
    finalTree: UiNode;
    profile: SelectorProfile;
    latestSnapshot: string;
    composerText: string;
    baseline: AssistantBubbleBaseline;
    baselineCopyCount: number;
    sawNewBubbleNode: boolean;
    signal: AbortSignal;
  }): Promise<{
    fullMarkdown: string;
    captureMethod: 'clipboard_copy' | 'a11y_tree';
  }> {
    const {
      finalTree,
      profile,
      latestSnapshot,
      composerText,
      baseline,
      baselineCopyCount,
      sawNewBubbleNode,
      signal,
    } = params;

    let fullMarkdown = latestSnapshot;
    let captureMethod: 'clipboard_copy' | 'a11y_tree' = 'a11y_tree';

    const copyChain = getSelectorChain(profile, 'copy_button_last');
    const copyNodes = copyChain.length > 0 ? findNodesByChain(finalTree, copyChain) : [];
    const copyBtn = findNodeByChain(finalTree, copyChain);

    if (copyBtn) {
      try {
        await this.driver.click(copyBtn);
        await sleep(this.copySettleMs, signal);
        const clipText = await this.driver.readClipboard();
        const normClip = normalizeAssistantText(clipText);
        const normLatest = normalizeAssistantText(latestSnapshot);
        const normPrompt = normalizeAssistantText(composerText);

        const isEchoedPrompt =
          normClip.length > 0 && normClip === normPrompt && normLatest !== normPrompt;

        const isStaleBaselineClipboard =
          normClip.length > 0 &&
          baseline.textSet.has(normClip) &&
          ((normLatest.length > 0 && normLatest !== normClip) ||
            (!sawNewBubbleNode && copyNodes.length <= baselineCopyCount));

        if (
          clipText &&
          clipText.trim().length > 0 &&
          !isEchoedPrompt &&
          !isStaleBaselineClipboard
        ) {
          fullMarkdown = clipText;
          captureMethod = 'clipboard_copy';
        }
      } catch {
        // Fall back to tree text
      }
    }

    if (captureMethod !== 'clipboard_copy') {
      const extracted = this.extractNewAssistantText(
        finalTree,
        profile,
        baseline,
        composerText,
      );
      if (extracted.text) {
        fullMarkdown = extracted.text;
      }

      // Muse v21 (aura-21-hatch) has no persistent inline Copy button; raw Markdown
      // (including `![...](...)` embeds and `[...](...)` links stripped by Compose TextViews)
      // is obtained via long-pressing the prose bubble and tapping Copy in its context menu.
      if (this.longPressCopyEnabled && !signal.aborted) {
        const proseNodes = this.extractNewProseNodes(
          finalTree,
          profile,
          baseline,
          composerText,
        );
        if (proseNodes.length === 1) {
          try {
            const copied = await this.longPressCopyFn({
              serial: this.serial,
              driver: this.driver,
              bubbleNode: proseNodes[0]!,
              renderedSnapshot: fullMarkdown,
              signal,
            });
            const normCopied = copied ? normalizeAssistantText(copied) : '';
            const normPrompt = normalizeAssistantText(composerText);
            if (
              copied &&
              copied.trim().length > 0 &&
              normCopied !== normPrompt &&
              !baseline.textSet.has(normCopied)
            ) {
              fullMarkdown = copied;
              captureMethod = 'clipboard_copy';
            }
          } catch {
            // Fall back to a11y_tree text
          }
        }
      }
    }

    return { fullMarkdown, captureMethod };
  }

  private async switchSessionIfNeeded(
    session: MuseSession,
    profile: SelectorProfile,
  ): Promise<void> {
    if (this.lastBoundSessionId === session.sessionId) {
      return;
    }

    const tree = await this.driver.dumpTree();

    if (session.turnCount === 0) {
      const newChatBtn = findNodeByChain(
        tree,
        getSelectorChain(profile, 'new_chat_button'),
      );
      if (newChatBtn) {
        await this.driver.click(newChatBtn);
        await sleep(Math.min(this.pollIntervalMs, 100));
      }
      this.lastBoundSessionId = session.sessionId;
      return;
    }

    // Only open the sidebar drawer when switching between two distinct active sessions
    // (never on a fresh restart/resume where Muse is already on the main chat).
    if (this.lastBoundSessionId !== null) {
      const sidebarBtn = findNodeByChain(
        tree,
        getSelectorChain(profile, 'sidebar_toggle'),
      );
      if (sidebarBtn) {
        await this.driver.click(sidebarBtn);
        await sleep(Math.min(this.pollIntervalMs, 100));
        const drawerTree = await this.driver.dumpTree();
        const escapedTag = session.museAnchorTag.replace(
          /[.*+?^${}()|[\]\\]/g,
          '\\$&',
        );
        const threadNode = findNodeByChain(drawerTree, [
          { textRegex: escapedTag },
          { contentDescRegex: escapedTag },
        ]);
        if (threadNode) {
          await this.driver.click(threadNode);
          await sleep(Math.min(this.pollIntervalMs, 100));
        }
      }
    }

    this.lastBoundSessionId = session.sessionId;
  }

  private async preparePayload(
    session: MuseSession,
    req: SubmitTurnRequest,
  ): Promise<{ composerText: string; pushedPaths: string[] }> {
    const pushedPaths: string[] = [];

    // Keep explicit attachment uploads separate from inline text delivery.
    // When Photo Picker media attachment is active, image attachments are pushed directly
    // into `/sdcard/Pictures/muse_bridge/` by attachMediaFn instead of Download/.
    for (const att of req.attachments ?? []) {
      if (this.attachMediaEnabled && att.mimeType.toLowerCase().startsWith('image/')) {
        continue;
      }
      const name = att.displayName ?? path.basename(att.localPath);
      const remotePath = await this.driver.pushAttachment(att.localPath, name);
      pushedPaths.push(remotePath);
    }

    let fullText = req.text;
    if (session.turnCount === 0 && !fullText.includes(session.museAnchorTag)) {
      fullText = `${session.museAnchorTag} ${fullText}`;
    }

    const composerText =
      Buffer.byteLength(fullText, 'utf8') > this.largePayloadBytes
        ? truncatePayloadToByteBudget(fullText, this.largePayloadBytes)
        : fullText;

    return { composerText, pushedPaths };
  }

  async submitTurn(
    sessionId: string,
    req: SubmitTurnRequest,
    emit: (event: TurnStreamEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }

    const turnController = new AbortController();
    const { signal, cleanup: cleanupMerged } = mergeSignals(
      turnController.signal,
      externalSignal,
    );
    this.activeControllers.set(sessionId, turnController);

    const startTime = Date.now();
    const turnNumber = ++this.globalTurnCounter;
    const turnId = `turn_${turnNumber}_${randomUUID().slice(0, 8)}`;
    let mutexAcquired = false;

    try {
      await this.acquireMutex(sessionId, signal, emit);
      mutexAcquired = true;

      if (signal.aborted) throw new CancelledError();

      const { profile } = await this.getActiveProfile();

      // 1. Pre-flight screen state check, auto-foreground Muse if needed & human intervention wait
      let screenState = await this.waitForHumanIfNeeded(emit, signal);
      if (screenState === 'APP_NOT_FOREGROUND') {
        emit({
          type: 'turn.status',
          message: 'Muse not in foreground; bringing Muse back to front...',
        });
        try {
          await this.foregroundAppFn(this.serial);
          for (let attempt = 0; attempt < 6; attempt++) {
            await sleep(Math.min(this.pollIntervalMs * 4, 600), signal);
            if (signal.aborted) throw new CancelledError();
            screenState = await this.waitForHumanIfNeeded(emit, signal);
            if (screenState !== 'APP_NOT_FOREGROUND') break;
          }
        } catch (err) {
          if (err instanceof CancelledError) throw err;
        }
      }
      if (screenState !== 'READY') {
        emit({
          type: 'turn.error',
          code: screenState,
          message: `Emulator screen is not ready: ${screenState}`,
          retryable: screenState === 'APP_NOT_FOREGROUND',
        });
        return;
      }

      // 2. Switch to thread or start new chat if needed
      await this.switchSessionIfNeeded(session, profile);

      // 3. Snapshot all existing assistant bubbles & copy buttons prior to send.
      //    If Muse posted proactive / async sub-agent bubble(s) while idle since our last
      //    delivered reply, surface them right away instead of swallowing them into baseline.
      const baselineTree = await this.driver.dumpTree();
      const unseenProactive = this.extractUnseenProactiveMessages(
        baselineTree,
        profile,
        session,
      );
      let proactivePrefix = '';
      if (unseenProactive.length > 0) {
        emit({
          type: 'turn.status',
          message: `Recovered ${unseenProactive.length} proactive Muse update${unseenProactive.length > 1 ? 's' : ''} posted while idle.`,
        });
        const formattedProactive = unseenProactive
          .map((msg) => `> **[Muse proactive update posted while idle]**\n>\n${msg.split('\n').map((l) => `> ${l}`).join('\n')}`)
          .join('\n\n');
        proactivePrefix = `${formattedProactive}\n\n---\n\n`;
        emit({
          type: 'turn.delta',
          textDelta: proactivePrefix,
          snapshotChars: proactivePrefix.length,
        });
        session.lastDeliveredAssistantTexts = [
          ...(session.lastDeliveredAssistantTexts ?? []),
          ...unseenProactive,
        ].slice(-12);
      }
      const baseline = this.captureBubbleBaseline(baselineTree, profile);

      // 4. Prepare inline text payload & push any explicit req.attachments
      const prepared = await this.preparePayload(session, req);

      // 5. Inject text and submit
      const composerChain = getSelectorChain(profile, 'composer_input');
      const sendChain = getSelectorChain(profile, 'send_button');
      const stopChain = getSelectorChain(profile, 'stop_button');
      const idleChain = getSelectorChain(profile, 'idle_indicator');
      const copyChain = getSelectorChain(profile, 'copy_button_last');
      const bubbleChain = getSelectorChain(profile, 'assistant_bubble_last');
      const listChain = getSelectorChain(profile, 'message_list');
      const loginChain = getSelectorChain(profile, 'login_wall');
      const sentinelChain = getSelectorChain(profile, 'sentinel_approval_modal');
      const baselineCopyCount =
        copyChain.length > 0 ? findNodesByChain(baselineTree, copyChain).length : 0;

      const submitOnce = async (skipPasteIfPopulated = false): Promise<boolean> => {
        const tree = await this.driver.dumpTree();
        const composer = findNodeByChain(tree, composerChain);
        if (!composer) {
          emit({
            type: 'turn.error',
            code: 'SELECTOR_DRIFT',
            message: 'Could not locate composer_input selector',
            retryable: false,
          });
          return false;
        }
        const existingComposerText = normalizeAssistantText(extractNodeText(composer));
        const hasPastedText =
          skipPasteIfPopulated &&
          existingComposerText.length > 0 &&
          existingComposerText.toLowerCase() !== 'message';
        if (!hasPastedText) {
          await this.driver.setTextOrPaste(composer, prepared.composerText);
        }

        let sendBtn = null;
        for (let attempt = 0; attempt < 10; attempt++) {
          if (signal.aborted) throw new CancelledError();
          const afterPasteTree = await this.driver.dumpTree();
          sendBtn = findNodeByChain(afterPasteTree, sendChain);
          if (sendBtn) break;
          await sleep(150, signal);
        }
        if (signal.aborted) throw new CancelledError();
        if (!sendBtn) {
          emit({
            type: 'turn.error',
            code: 'SELECTOR_DRIFT',
            message: 'Could not locate send_button selector',
            retryable: false,
          });
          return false;
        }
        await this.driver.click(sendBtn);
        return true;
      };

      let attachedRemotePaths: string[] = [];
      let attachedImagesCount = 0;
      if (this.attachMediaEnabled && (req.attachments?.length ?? 0) > 0) {
        const imageAtts = (req.attachments ?? []).filter((a) =>
          a.mimeType.toLowerCase().startsWith('image/'),
        );
        if (imageAtts.length > 0) {
          const attachChain = getSelectorChain(profile, 'attach_button');
          const attachBtn = findNodeByChain(baselineTree, attachChain);
          if (attachBtn) {
            // Paste text BEFORE opening Photo Picker so ClipboardTrampolineActivity never
            // steals focus from AuraMainActivity after the image thumbnail is uploaded.
            const visionCuedText = prepared.composerText.replace(
              /\[Attached image\s+"([^"]+)"\s+is saved at:\s*([^\]]+)\]/gi,
              (_m, name: string, filePath: string) =>
                `[Image "${name}" is attached directly to this message — inspect it natively with your own vision (do NOT run external VLM/Python vision scripts to describe it). Local path if needed for non-vision file tools: ${filePath.trim()}]`,
            );
            const preComposer = findNodeByChain(baselineTree, composerChain);
            if (preComposer) {
              try {
                await this.driver.setTextOrPaste(preComposer, visionCuedText);
              } catch {
                // Will paste in submitOnce fallback
              }
            }

            emit({
              type: 'turn.status',
              message: `Attaching ${imageAtts.length} image${imageAtts.length > 1 ? 's' : ''} to Muse...`,
            });
            try {
              const preAttachTree = await this.driver.dumpTree();
              const liveAttachBtn =
                findNodeByChain(preAttachTree, attachChain) ?? attachBtn;
              const attachRes = await this.attachMediaFn({
                serial: this.serial,
                driver: this.driver,
                attachments: imageAtts,
                attachButton: liveAttachBtn,
                signal,
              });
              attachedRemotePaths = attachRes.remotePaths;
              attachedImagesCount = attachRes.attachedCount;
              if (attachRes.attachedCount > 0) {
                prepared.composerText = visionCuedText;
                emit({
                  type: 'turn.status',
                  message: `Attached ${attachRes.attachedCount}/${imageAtts.length} image${imageAtts.length > 1 ? 's' : ''} natively to Muse.`,
                });
              } else {
                emit({
                  type: 'turn.status',
                  message: `Warning: Photo Picker attached 0/${imageAtts.length} image${imageAtts.length > 1 ? 's' : ''}; sending text-only prompt.`,
                });
              }
            } catch {
              emit({
                type: 'turn.status',
                message: `Warning: image attachment failed; sending text-only prompt.`,
              });
            }
          }
        }
      }

      const submittedOk = await submitOnce(attachedImagesCount > 0);
      if (attachedRemotePaths.length > 0) {
        void cleanupRemoteMediaPaths(this.serial, attachedRemotePaths).catch(() => {});
      }
      if (!submittedOk) return;

      emit({ type: 'turn.started', turnId });

      // 6. Start streaming delta watcher concurrently
      const watchController = new AbortController();
      let latestSnapshot = '';
      let lastEmittedSnapshot = '';
      let lastTextChangeAt = Date.now();
      let lastTextHash = hashText('');
      const normalizedComposerText = normalizeAssistantText(prepared.composerText);
      let sawNewBubbleNode = false;
      let hasAuthoritativeTreeBubble =
        baseline.count > 0 ||
        profile.id === 'aura-21-hatch' ||
        Boolean(findNodeByChain(baselineTree, [{ resourceId: 'hatch-message-input' }]));

      const onSnapshot = (rawSnap: string, fromTree = false): void => {
        const snap = normalizeAssistantText(rawSnap);
        if (!snap) return;
        // When the app exposes a dedicated assistant bubble selector (e.g. hatch-message-assistant),
        // ignore noisy global accessibility chrome events (Voice input, Stop generating, timestamps).
        if (!fromTree && hasAuthoritativeTreeBubble) return;
        // Unstructured stream notifications must never emit a previous turn's baseline text or echoed prompt.
        if (!fromTree && (baseline.textSet.has(snap) || snap === normalizedComposerText)) {
          return;
        }
        if (snap === latestSnapshot) return;

        const delta = computeDelta(lastEmittedSnapshot, snap);
        if (delta.length === 0) {
          // Even if a Markdown re-render (e.g. closing `*italic*`) removed markers without adding
          // net new characters yet, keep the authoritative tree snapshot & change clock current so
          // subsequent tokens stream cleanly and stabilization never fires prematurely.
          // Ignore unrelated shorter snapshots (e.g., transient accessory chrome).
          if (fromTree) {
            const prevPlain = stripMarkdownMarkers(lastEmittedSnapshot);
            const nextPlain = stripMarkdownMarkers(snap);
            const isRelatedRerender =
              !lastEmittedSnapshot ||
              (prevPlain.length > 0 &&
                (nextPlain.startsWith(prevPlain) || prevPlain.startsWith(nextPlain))) ||
              snap.length >= latestSnapshot.length;
            if (isRelatedRerender) {
              latestSnapshot = snap;
              lastTextChangeAt = Date.now();
              lastTextHash = hashText(snap);
              if (!lastEmittedSnapshot || (prevPlain && nextPlain.startsWith(prevPlain))) {
                lastEmittedSnapshot = snap;
              }
            }
          }
          return;
        }

        latestSnapshot = snap;
        lastEmittedSnapshot = snap;
        lastTextChangeAt = Date.now();
        lastTextHash = hashText(snap);
        emit({
          type: 'turn.delta',
          textDelta: delta,
          snapshotChars: snap.length,
        });
      };

      const watchPromise =
        this.driver.mode === 'adb-uiautomator' && bubbleChain.length > 0
          ? Promise.resolve()
          : this.driver
              .watchTextDeltas(listChain, (s) => onSnapshot(s, false), watchController.signal)
              .catch(() => {
                // Non-fatal; polling loop below also reads tree text
              });

      try {
        const turnTimeoutMs = req.timeoutMs ?? this.turnTimeoutMs;
        const turnDeadline = Date.now() + turnTimeoutMs;
        let submitDeadline = Date.now() + this.submitTimeoutMs;
        let retriedSend = false;
        let state: 'SUBMITTED' | 'STREAMING' | 'STABILIZING' = 'SUBMITTED';
        let stabilizeHash = '';
        let stabilizeSince = 0;
        let idleEmptySince = 0;
        let consecutiveDumpErrors = 0;

        while (Date.now() < turnDeadline) {
          if (signal.aborted) throw new CancelledError();

          let tree: UiNode;
          try {
            tree = await this.driver.dumpTree();
            consecutiveDumpErrors = 0;
          } catch (dumpErr) {
            if (signal.aborted) throw new CancelledError();
            consecutiveDumpErrors++;
            if (consecutiveDumpErrors >= 3) {
              throw dumpErr;
            }
            // Tolerate transient a11y-bridge hiccups (e.g. Gboard/Compose layout stalls)
            // and attempt best-effort reconnect if the WebSocket dropped.
            if (
              dumpErr instanceof Error &&
              /not connected|closed/i.test(dumpErr.message)
            ) {
              try {
                await this.driver.connect(this.serial);
              } catch {
                // Retry on next poll iteration
              }
            }
            await sleep(500, signal);
            continue;
          }

          // Detect mid-turn login / Sentinel modal (excluding chat message & composer bubbles)
          const chromeTree = stripChatContentSubtrees(tree);
          if (chromeTree && loginChain.length > 0 && findNodeByChain(chromeTree, loginChain)) {
            await this.waitForHumanIfNeeded(emit, signal, 'LOGIN_REQUIRED');
            submitDeadline = Date.now() + this.submitTimeoutMs;
            continue;
          }
          if (chromeTree && sentinelChain.length > 0 && findNodeByChain(chromeTree, sentinelChain)) {
            await this.waitForHumanIfNeeded(emit, signal, 'SENTINEL_PENDING');
            submitDeadline = Date.now() + this.submitTimeoutMs;
            continue;
          }

          const stopBtn = findNodeByChain(tree, stopChain);
          const copyBtn = findNodeByChain(tree, copyChain);
          const sendBtn = findNodeByChain(tree, sendChain);
          const idleBtn = idleChain.length > 0 ? findNodeByChain(tree, idleChain) : null;
          const extracted = this.extractNewAssistantText(
            tree,
            profile,
            baseline,
            prepared.composerText,
          );

          if (extracted.hasBubbleNode) {
            hasAuthoritativeTreeBubble = true;
          }
          if (extracted.sawNewBubbleNode) {
            sawNewBubbleNode = true;
          }
          if (extracted.text) {
            onSnapshot(extracted.text, true);
          }

          const sawResponseSignal = Boolean(stopBtn) || latestSnapshot.length > 0;

          if (state === 'SUBMITTED') {
            if (sawResponseSignal) {
              state = 'STREAMING';
            } else if (Date.now() >= submitDeadline) {
              if (!retriedSend) {
                retriedSend = true;
                const retryOk = await submitOnce();
                if (!retryOk) return;
                submitDeadline = Date.now() + this.submitTimeoutMs;
              } else {
                emit({
                  type: 'turn.error',
                  code: 'SUBMIT_TIMEOUT',
                  message: `No response or stop button appeared within ${this.submitTimeoutMs}ms`,
                  retryable: true,
                });
                return;
              }
            }
          }

          if (state === 'STREAMING' || state === 'STABILIZING') {
            const idleSignal =
              !stopBtn &&
              (Boolean(copyBtn) || Boolean(sendBtn) || Boolean(idleBtn));
            const currentHash = hashText(latestSnapshot);

            if (stopBtn || !idleSignal) {
              state = 'STREAMING';
              stabilizeSince = 0;
              stabilizeHash = '';
              idleEmptySince = 0;
            } else if (idleSignal && latestSnapshot.length === 0) {
              if (idleEmptySince === 0) {
                idleEmptySince = Date.now();
              } else if (Date.now() - idleEmptySince >= this.emptyResponseTimeoutMs) {
                emit({
                  type: 'turn.error',
                  code: 'EMPTY_RESPONSE',
                  message: `Muse returned to idle without producing a reply after ${this.emptyResponseTimeoutMs}ms`,
                  retryable: true,
                });
                return;
              }
            } else if (idleSignal && latestSnapshot.length > 0) {
              idleEmptySince = 0;
              const requiredStableMs = effectiveStabilizeWindowMs(
                latestSnapshot,
                this.stabilizeMs,
              );
              if (state !== 'STABILIZING' || currentHash !== stabilizeHash) {
                state = 'STABILIZING';
                stabilizeHash = currentHash;
                stabilizeSince = Date.now();
              } else if (
                Date.now() - stabilizeSince >= requiredStableMs &&
                currentHash === lastTextHash &&
                Date.now() - lastTextChangeAt >= requiredStableMs
              ) {
                break;
              }
            }
          }

          await sleep(this.pollIntervalMs, signal);
        }

        if (Date.now() >= turnDeadline) {
          emit({
            type: 'turn.error',
            code: 'TURN_TIMEOUT',
            message: `Turn timed out after ${turnTimeoutMs}ms`,
            retryable: true,
          });
          return;
        }
      } finally {
        watchController.abort();
        await watchPromise;
      }

      if (signal.aborted) throw new CancelledError();

      // 7. CAPTURING: prefer lossless native Copy button -> clipboard read
      let finalTree: UiNode | null = null;
      try {
        finalTree = await this.driver.dumpTree();
      } catch {
        // Fall back to latestSnapshot if a11y-bridge stalls on the final dump
      }
      const { fullMarkdown, captureMethod } = finalTree
        ? await this.captureFinalText({
            finalTree,
            profile,
            latestSnapshot,
            composerText: prepared.composerText,
            baseline,
            baselineCopyCount,
            sawNewBubbleNode,
            signal,
          })
        : { fullMarkdown: latestSnapshot, captureMethod: 'a11y_tree' as const };

      session.turnCount += 1;
      session.lastUsedAt = new Date().toISOString();
      if (finalTree) {
        const deliveredProse = this.extractNewProseNodes(
          finalTree,
          profile,
          baseline,
          prepared.composerText,
        )
          .map((n) => normalizeAssistantText(extractNodeText(n)))
          .filter((t) => t.length > 0);
        if (deliveredProse.length > 0) {
          session.lastDeliveredAssistantTexts = [
            ...(session.lastDeliveredAssistantTexts ?? []),
            ...deliveredProse,
          ].slice(-12);
        } else if (fullMarkdown) {
          session.lastDeliveredAssistantTexts = [
            ...(session.lastDeliveredAssistantTexts ?? []),
            normalizeAssistantText(fullMarkdown),
          ].slice(-12);
        }
      } else if (fullMarkdown) {
        session.lastDeliveredAssistantTexts = [
          ...(session.lastDeliveredAssistantTexts ?? []),
          normalizeAssistantText(fullMarkdown),
        ].slice(-12);
      }

      if (captureMethod === 'a11y_tree' && fullMarkdown) {
        const finalTailDelta = computeDelta(lastEmittedSnapshot, fullMarkdown);
        if (finalTailDelta) {
          lastEmittedSnapshot = fullMarkdown;
          emit({
            type: 'turn.delta',
            textDelta: finalTailDelta,
            snapshotChars: fullMarkdown.length,
          });
        }
      }

      const voiceClips: CapturedVoiceClip[] = [];
      if (this.captureVoiceClips && finalTree && !signal.aborted) {
        const newAudioWidgets = this.extractNewAudioWidgets(
          finalTree,
          profile,
          baseline,
          prepared.composerText,
        );
        for (let idx = 0; idx < newAudioWidgets.length; idx++) {
          if (signal.aborted) break;
          const widget = newAudioWidgets[idx]!;
          const clipTurnId =
            newAudioWidgets.length > 1 ? `${turnId}_v${idx + 1}` : turnId;
          emit({
            type: 'turn.status',
            message: `Capturing Muse voice message${widget.durationLabel ? ` (${widget.durationLabel})` : ''}...`,
          });
          try {
            if (widget.isPlaying) {
              await this.driver.click(widget.playButton);
              await sleep(200, signal);
            }
            const clip = await this.captureVoiceClipFn({
              serial: this.serial,
              sessionId: session.sessionId,
              turnId: clipTurnId,
              widget,
              voiceOutputDir: this.voiceOutputDir,
              maxDurationSec: this.voiceMaxDurationSec,
              transcriptPreview: fullMarkdown,
              signal,
              onStartPlayback: async () => {
                await this.driver.click(widget.playButton);
              },
            });
            if (clip) {
              voiceClips.push(clip);
            } else {
              emit({
                type: 'turn.status',
                message: 'Warning: Muse voice capture produced no audio file.',
              });
            }
          } catch (voiceErr) {
            emit({
              type: 'turn.status',
              message: `Warning: Muse voice capture failed (${voiceErr instanceof Error ? voiceErr.message : String(voiceErr)}).`,
            });
          }
        }
      }

      emit({
        type: 'turn.done',
        turnId,
        fullMarkdown: proactivePrefix ? `${proactivePrefix}${fullMarkdown}` : fullMarkdown,
        captureMethod,
        durationMs: Date.now() - startTime,
        ...(voiceClips.length > 0 ? { voiceClips } : {}),
      });
    } catch (err) {
      if (err instanceof CancelledError || signal.aborted) {
        // Attempt to stop generation in Muse on abort
        try {
          const { profile } = await this.getActiveProfile();
          const tree = await this.driver.dumpTree();
          const stopBtn = findNodeByChain(
            tree,
            getSelectorChain(profile, 'stop_button'),
          );
          if (stopBtn) await this.driver.click(stopBtn);
        } catch {
          // Ignore best-effort stop errors
        }
        emit({
          type: 'turn.error',
          code: 'CANCELLED',
          message: err instanceof Error ? err.message : 'Turn cancelled',
          retryable: false,
        });
        return;
      }

      emit({
        type: 'turn.error',
        code: 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
        retryable: true,
      });
    } finally {
      cleanupMerged();
      if (this.activeControllers.get(sessionId) === turnController) {
        this.activeControllers.delete(sessionId);
      }
      if (mutexAcquired) {
        this.releaseMutex();
      }
    }
  }
}
