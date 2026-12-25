import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CapturedVoiceClip, UiNode } from '@muse-hands/shared';
import { extractNodeText } from './selectors.js';

export interface DetectedAudioWidget {
  node: UiNode;
  playButton: UiNode;
  progressBar?: UiNode;
  isPlaying: boolean;
  isSeekBar?: boolean;
  durationLabel?: string;
  durationSec?: number;
}

export interface VoiceCaptureParams {
  serial: string;
  sessionId: string;
  turnId: string;
  widget: DetectedAudioWidget;
  voiceOutputDir: string;
  maxDurationSec: number;
  transcriptPreview?: string;
  onStartPlayback: () => Promise<void>;
  signal?: AbortSignal;
}

export type VoiceCaptureFn = (
  params: VoiceCaptureParams,
) => Promise<CapturedVoiceClip | null>;

export const DEFAULT_VOICE_MAX_DURATION_SEC = 120;
const MIN_VALID_PCM_BYTES = 48_000; // ~0.25s of 48kHz stereo s16le
const MIN_VALID_AUDIO_BYTES = 512;
const REMOTE_SCRCPY_SERVER = '/data/local/tmp/scrcpy-server.jar';

const pushedServerSerials = new Set<string>();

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

function execFileOutput(
  cmd: string,
  args: string[],
  timeoutMs = 8_000,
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

async function execAdbBestEffort(
  serial: string,
  args: string[],
  timeoutMs = 8_000,
): Promise<string> {
  const res = await execFileOutput(resolveAdbBinary(), ['-s', serial, ...args], timeoutMs);
  return res.stdout;
}

function findWindowsWingetFiles(
  fileName: string,
  packagePrefix?: string,
): string[] {
  if (process.platform !== 'win32') return [];
  const results: string[] = [];
  const localAppData =
    process.env.LOCALAPPDATA?.trim() ||
    (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : '');
  const userProfile = process.env.USERPROFILE?.trim() || '';

  if (localAppData) {
    const linkCandidate = path.join(localAppData, 'Microsoft', 'WinGet', 'Links', fileName);
    if (existsSync(linkCandidate)) results.push(linkCandidate);

    const pkgsRoot = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (existsSync(pkgsRoot)) {
      try {
        for (const pkgDir of readdirSync(pkgsRoot)) {
          if (packagePrefix && !pkgDir.toLowerCase().startsWith(packagePrefix.toLowerCase())) {
            continue;
          }
          const fullPkg = path.join(pkgsRoot, pkgDir);
          const direct = path.join(fullPkg, fileName);
          if (existsSync(direct)) results.push(direct);
          try {
            for (const sub of readdirSync(fullPkg)) {
              const subFull = path.join(fullPkg, sub);
              for (const rel of [fileName, path.join('bin', fileName)]) {
                const candidate = path.join(subFull, rel);
                if (existsSync(candidate)) results.push(candidate);
              }
            }
          } catch {
            // ignore non-directory entries
          }
        }
      } catch {
        // ignore unreadable WinGet root
      }
    }
  }

  if (userProfile) {
    const scoopCandidate = path.join(userProfile, 'scoop', 'shims', fileName);
    if (existsSync(scoopCandidate)) results.push(scoopCandidate);
  }

  return results;
}

export function resolveFfmpegToolBinary(tool: 'ffmpeg' | 'ffprobe'): string {
  const envKey = tool === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
  const fromEnv = process.env[envKey]?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  if (process.platform === 'win32') {
    const exeName = `${tool}.exe`;
    const candidates = findWindowsWingetFiles(exeName, 'Gyan.FFmpeg');
    if (candidates.length > 0) return candidates[0]!;
  }
  return tool;
}

async function resolveScrcpyServerInfo(): Promise<{
  serverJarPath: string;
  version: string;
} | null> {
  const envJar = process.env.SCRCPY_SERVER_PATH?.trim();

  const scrcpyBins: string[] = [];
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const locRes = await execFileOutput(locator, ['scrcpy'], 5_000);
  for (const line of locRes.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) scrcpyBins.push(trimmed);
  }
  if (process.platform === 'win32') {
    for (const c of findWindowsWingetFiles('scrcpy.exe', 'Genymobile.scrcpy')) {
      if (!scrcpyBins.includes(c)) scrcpyBins.push(c);
    }
  }

  const scrcpyCmd = scrcpyBins[0] ?? 'scrcpy';
  const verRes = await execFileOutput(scrcpyCmd, ['--version'], 5_000);
  const verMatch = /scrcpy\s+([0-9]+(?:\.[0-9]+)*)/i.exec(verRes.stdout + verRes.stderr);
  const version = verMatch?.[1] ?? '4.0';

  if (envJar && existsSync(envJar)) {
    return { serverJarPath: envJar, version };
  }

  for (const binPath of scrcpyBins) {
    const dir = path.dirname(binPath);
    for (const candidate of [
      path.join(dir, 'scrcpy-server'),
      path.join(dir, 'scrcpy-server.jar'),
      path.resolve(dir, '..', 'share', 'scrcpy', 'scrcpy-server'),
    ]) {
      if (existsSync(candidate)) {
        return { serverJarPath: candidate, version };
      }
    }
  }

  if (process.platform === 'win32') {
    for (const candidate of [
      ...findWindowsWingetFiles('scrcpy-server', 'Genymobile.scrcpy'),
      ...findWindowsWingetFiles('scrcpy-server.jar', 'Genymobile.scrcpy'),
    ]) {
      if (existsSync(candidate)) {
        return { serverJarPath: candidate, version };
      }
    }
  }

  return null;
}

async function allocateEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 27991;
      srv.close(() => resolve(port));
    });
  });
}

async function getMusicStreamVolume(serial: string): Promise<number | null> {
  const out = await execAdbBestEffort(serial, [
    'shell',
    'cmd',
    'media_session',
    'volume',
    '--stream',
    '3',
    '--get',
  ]);
  const m = /volume is (\d+)/i.exec(out);
  if (!m) return null;
  const parsed = Number.parseInt(m[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

async function setMusicStreamVolume(serial: string, level: number): Promise<void> {
  await execAdbBestEffort(serial, [
    'shell',
    'cmd',
    'media_session',
    'volume',
    '--stream',
    '3',
    '--set',
    String(Math.max(0, Math.min(15, Math.round(level)))),
  ]);
}

async function rewindProgressBarToStart(
  serial: string,
  progressBar: UiNode | undefined,
): Promise<void> {
  if (!progressBar) return;
  const { left, top, right, bottom } = progressBar.bounds;
  if (right <= left || bottom <= top) return;
  const tapX = Math.round(left + 2);
  const tapY = Math.round((top + bottom) / 2);
  await execAdbBestEffort(serial, ['shell', 'input', 'tap', String(tapX), String(tapY)]);
}

async function isHatchAudioPlaying(serial: string): Promise<boolean> {
  const out = await execAdbBestEffort(serial, ['shell', 'dumpsys', 'media_session'], 4_000);
  const idx = out.indexOf('HatchAudioPlayer');
  if (idx === -1) return false;
  const snippet = out.slice(idx, idx + 800);
  return /state=PLAYING\(3\)/i.test(snippet);
}

async function probeDurationSeconds(filePath: string): Promise<number | undefined> {
  const res = await execFileOutput(
    resolveFfmpegToolBinary('ffprobe'),
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      filePath,
    ],
    5_000,
  );
  if (!res.ok || !res.stdout) return undefined;
  const parsed = Number.parseFloat(res.stdout.trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
}

function formatDurationLabel(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${String(rem).padStart(2, '0')}`;
}

export function parseDurationSeconds(label: string | undefined): number | undefined {
  if (!label) return undefined;
  const m = /^\s*(\d+):(\d{2})(?::(\d{2}))?\s*$/.exec(label);
  if (!m) return undefined;
  if (m[3] !== undefined) {
    const h = Number.parseInt(m[1]!, 10);
    const min = Number.parseInt(m[2]!, 10);
    const sec = Number.parseInt(m[3]!, 10);
    return h * 3600 + min * 60 + sec;
  }
  const min = Number.parseInt(m[1]!, 10);
  const sec = Number.parseInt(m[2]!, 10);
  return min * 60 + sec;
}

/**
 * Detects a Muse voice-note audio player bubble (`hatch-message-assistant*` containing
 * an "Audio progress" ProgressBar/SeekBar or a Play/Pause Button with a duration timestamp).
 */
export function extractAudioWidgetInfo(node: UiNode): DetectedAudioWidget | null {
  let playButton: UiNode | null = null;
  let progressBar: UiNode | undefined;
  let isPlaying = false;
  let isSeekBar = false;
  let hasAudioProgress = false;
  let durationLabel: string | undefined;

  const visit = (n: UiNode): void => {
    const cls = n.className ?? '';
    const desc = (n.contentDesc ?? '').trim();
    const txt = (n.text ?? '').trim();

    if (/(ProgressBar|SeekBar)$/i.test(cls) && /audio/i.test(desc)) {
      hasAudioProgress = true;
      progressBar = n;
      if (/SeekBar$/i.test(cls)) {
        isSeekBar = true;
      }
    }
    if (/Button$/i.test(cls) && /^(play|pause)$/i.test(desc)) {
      playButton = n;
      isPlaying = /^pause$/i.test(desc);
    }
    if (!durationLabel && /^\d+:\d{2}(?::\d{2})?$/.test(txt)) {
      durationLabel = txt;
    }

    for (const child of n.children) {
      visit(child);
    }
  };

  visit(node);

  if (!playButton) return null;
  if (!hasAudioProgress) {
    const allText = extractNodeText(node).trim();
    if (allText && !/^\d+:\d{2}(?::\d{2})?$/.test(allText)) {
      return null;
    }
  }

  const parsedSec = parseDurationSeconds(durationLabel);
  // When Muse switches the widget to a SeekBar (playing/paused mid-clip), the timestamp shows
  // elapsed playback time (e.g. "0:00" or "0:15") rather than total duration.
  const reliableDurationSec =
    !isSeekBar && parsedSec !== undefined && parsedSec > 0 ? parsedSec : undefined;

  return {
    node,
    playButton,
    ...(progressBar ? { progressBar } : {}),
    isPlaying,
    isSeekBar,
    ...(reliableDurationSec !== undefined ? { durationLabel } : {}),
    durationSec: reliableDurationSec,
  };
}

export function resolveDefaultVoiceDir(): string {
  const fromEnv = process.env.MUSE_VOICE_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const here = path.dirname(fileURLToPath(import.meta.url));
  // packages/app-shim/dist -> repo root -> voices/
  return path.resolve(here, '..', '..', '..', 'voices');
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'default';
}

function formatFileTimestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '_',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function runFfmpeg(args: string[], signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const child = spawn(resolveFfmpegToolBinary('ffmpeg'), args, { stdio: 'ignore', windowsHide: true });

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.once('error', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    });
    child.once('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(code === 0);
    });
  });
}

async function encodePcmToM4a(
  rawPcmPath: string,
  finalM4aPath: string,
  signal?: AbortSignal,
): Promise<boolean> {
  // Normalize loudness to -16 LUFS first (Android emulator REMOTE_SUBMIX output is ~25 dB quiet),
  // then trim leading/trailing dead digital silence without clipping soft breaths/whispers.
  const filter = [
    'loudnorm=I=-16:TP=-1.5:LRA=11',
    'silenceremove=start_periods=1:start_silence=0.2:start_threshold=-50dB:detection=peak',
    'areverse',
    'silenceremove=start_periods=1:start_silence=0.2:start_threshold=-50dB:detection=peak',
    'areverse',
  ].join(',');

  const trimmedOk = await runFfmpeg(
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      rawPcmPath,
      '-af',
      filter,
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      finalM4aPath,
    ],
    signal,
  );
  if (trimmedOk && existsSync(finalM4aPath)) {
    try {
      if (statSync(finalM4aPath).size >= MIN_VALID_AUDIO_BYTES) {
        return true;
      }
    } catch {
      // fall through
    }
  }

  // Fallback: normalize without silence trim.
  const plainOk = await runFfmpeg(
    [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-i',
      rawPcmPath,
      '-af',
      'loudnorm=I=-16:TP=-1.5:LRA=11',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-b:a',
      '128k',
      '-movflags',
      '+faststart',
      finalM4aPath,
    ],
    signal,
  );
  if (plainOk && existsSync(finalM4aPath)) {
    try {
      return statSync(finalM4aPath).size >= MIN_VALID_AUDIO_BYTES;
    } catch {
      return false;
    }
  }
  return false;
}

function appendVoiceManifestEntry(
  voiceOutputDir: string,
  entry: Record<string, unknown>,
): void {
  try {
    mkdirSync(voiceOutputDir, { recursive: true });
    appendFileSync(
      path.join(voiceOutputDir, 'index.jsonl'),
      `${JSON.stringify(entry)}\n`,
      'utf8',
    );
  } catch {
    // Non-fatal metadata index write
  }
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

async function connectWithRetry(
  port: number,
  maxWaitMs: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  const deadline = Date.now() + maxWaitMs;
  let lastErr: Error = new Error('Timed out connecting to scrcpy-server audio socket');
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const sock = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.createConnection({ host: '127.0.0.1', port });
        let settled = false;
        const onData = (chunk: Buffer) => {
          if (settled) return;
          settled = true;
          s.removeListener('error', onError);
          s.removeListener('close', onClose);
          // Re-emit first chunk after listener transfer by pausing + unshifting.
          s.pause();
          s.unshift(chunk);
          resolve(s);
        };
        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          s.destroy();
          reject(err);
        };
        const onClose = () => {
          if (settled) return;
          settled = true;
          reject(new Error('scrcpy-server socket closed before handshake'));
        };
        s.once('data', onData);
        s.once('error', onError);
        s.once('close', onClose);
      });
      return sock;
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      await sleepMs(150, signal);
    }
  }
  throw lastErr;
}

/**
 * Captures a Muse voice message silently by streaming raw 48 kHz stereo PCM directly from
 * Android's `scrcpy-server` over an `adb forward` TCP socket (avoiding the Windows `scrcpy.exe`
 * SDL recorder crash completely), rewinds the audio progress bar to 0:00, triggers playback,
 * stops automatically once `HatchAudioPlayer` finishes (or hits the duration limit), and encodes
 * a `-16 LUFS` normalized, silence-trimmed `+faststart` `.m4a` via `ffmpeg`.
 */
export async function captureVoiceClipWithScrcpy(
  params: VoiceCaptureParams,
): Promise<CapturedVoiceClip | null> {
  const {
    serial,
    sessionId,
    turnId,
    widget,
    voiceOutputDir,
    maxDurationSec,
    transcriptPreview,
    onStartPlayback,
    signal,
  } = params;

  if (signal?.aborted) return null;

  const serverInfo = await resolveScrcpyServerInfo();
  if (!serverInfo) return null;

  const sessionDir = path.join(voiceOutputDir, sanitizeSegment(sessionId));
  mkdirSync(sessionDir, { recursive: true });

  const now = new Date();
  const baseName = `${formatFileTimestamp(now)}_${sanitizeSegment(turnId)}`;
  const rawPcmPath = path.join(sessionDir, `${baseName}.raw.pcm`);
  const finalPath = path.join(sessionDir, `${baseName}.m4a`);

  const hasReliableDuration = widget.durationSec !== undefined && widget.durationSec > 0;
  const boundedDuration = hasReliableDuration
    ? Math.max(1, Math.min(widget.durationSec!, maxDurationSec))
    : Math.min(60, maxDurationSec);
  const maxRecordMs = (boundedDuration + 4) * 1_000;

  const adbBin = resolveAdbBinary();
  let remoteExists = false;
  if (pushedServerSerials.has(serial)) {
    const checkRes = await execFileOutput(
      adbBin,
      ['-s', serial, 'shell', `test -f ${REMOTE_SCRCPY_SERVER} && echo OK`],
      4_000,
    );
    remoteExists = checkRes.ok && checkRes.stdout.includes('OK');
  }
  if (!remoteExists) {
    const pushRes = await execFileOutput(
      adbBin,
      ['-s', serial, 'push', serverInfo.serverJarPath, REMOTE_SCRCPY_SERVER],
      10_000,
    );
    if (!pushRes.ok) return null;
    pushedServerSerials.add(serial);
  }

  const scid = randomBytes(4).toString('hex');
  const localPort = await allocateEphemeralPort();
  const forwardRes = await execFileOutput(
    adbBin,
    ['-s', serial, 'forward', `tcp:${localPort}`, `localabstract:scrcpy_${scid}`],
    5_000,
  );
  if (!forwardRes.ok) return null;

  const previousVolume = await getMusicStreamVolume(serial);
  if (previousVolume !== null && previousVolume < 15) {
    await setMusicStreamVolume(serial, 15);
  }

  const serverCmd = [
    `CLASSPATH=${REMOTE_SCRCPY_SERVER}`,
    'app_process',
    '/',
    'com.genymobile.scrcpy.Server',
    serverInfo.version,
    `scid=${scid}`,
    'tunnel_forward=true',
    'video=false',
    'audio=true',
    'audio_source=output',
    'audio_codec=raw',
    'control=false',
    'send_device_meta=false',
    'send_frame_meta=false',
  ].join(' ');

  const serverProc = spawn(adbBin, ['-s', serial, 'shell', serverCmd], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
  });

  let sock: net.Socket | null = null;
  let ws: ReturnType<typeof createWriteStream> | null = null;
  let totalPcmBytes = 0;

  try {
    sock = await connectWithRetry(localPort, 4_000, signal);
    if (signal?.aborted) return null;

    ws = createWriteStream(rawPcmPath);
    // Strip the 5-byte scrcpy raw-audio preamble: 1 dummy byte (0x00) + 4-byte codec ID ("\0raw").
    let headerBytesToSkip = 5;

    sock.on('data', (chunk: Buffer) => {
      if (headerBytesToSkip > 0) {
        if (chunk.length <= headerBytesToSkip) {
          headerBytesToSkip -= chunk.length;
          return;
        }
        chunk = chunk.subarray(headerBytesToSkip);
        headerBytesToSkip = 0;
      }
      if (chunk.length > 0 && ws && !ws.destroyed) {
        totalPcmBytes += chunk.length;
        ws.write(chunk);
      }
    });
    sock.resume();

    await sleepMs(200, signal);
    if (signal?.aborted) return null;

    await rewindProgressBarToStart(serial, widget.progressBar);
    await onStartPlayback();

    const deadline = Date.now() + maxRecordMs;
    const minPlayWaitUntil = Date.now() + 2_000;
    let sawPlaying = false;
    let stoppedTicks = 0;

    while (Date.now() < deadline && !signal?.aborted) {
      await sleepMs(750, signal);
      if (signal?.aborted) break;
      const playing = await isHatchAudioPlaying(serial);
      if (playing) {
        sawPlaying = true;
        stoppedTicks = 0;
      } else if (sawPlaying && Date.now() >= minPlayWaitUntil) {
        stoppedTicks++;
        if (stoppedTicks >= 2) {
          break;
        }
      }
    }
  } catch {
    try {
      if (existsSync(rawPcmPath)) unlinkSync(rawPcmPath);
    } catch {
      // ignore
    }
    return null;
  } finally {
    try {
      sock?.destroy();
    } catch {
      // ignore
    }
    if (ws) {
      await new Promise<void>((resolve) => {
        ws!.end(() => resolve());
      });
    }
    try {
      serverProc.kill();
    } catch {
      // ignore
    }
    await execAdbBestEffort(serial, ['forward', '--remove', `tcp:${localPort}`], 4_000);
    if (previousVolume !== null && previousVolume < 15) {
      await setMusicStreamVolume(serial, previousVolume);
    }
  }

  if (signal?.aborted || totalPcmBytes < MIN_VALID_PCM_BYTES || !existsSync(rawPcmPath)) {
    try {
      if (existsSync(rawPcmPath)) unlinkSync(rawPcmPath);
    } catch {
      // ignore
    }
    return null;
  }

  const encodedOk = await encodePcmToM4a(rawPcmPath, finalPath, signal);
  try {
    if (existsSync(rawPcmPath)) unlinkSync(rawPcmPath);
  } catch {
    // ignore
  }
  if (!encodedOk) {
    try {
      if (existsSync(finalPath)) unlinkSync(finalPath);
    } catch {
      // ignore
    }
    return null;
  }

  const normalizedPath = finalPath.replace(/\\/g, '/');
  const probedSec = await probeDurationSeconds(finalPath);
  const finalDurationSec = probedSec ?? widget.durationSec;
  const finalDurationLabel =
    widget.durationLabel ??
    (finalDurationSec !== undefined ? formatDurationLabel(finalDurationSec) : undefined);

  appendVoiceManifestEntry(voiceOutputDir, {
    capturedAt: now.toISOString(),
    sessionId,
    turnId,
    filePath: normalizedPath,
    mimeType: 'audio/mp4',
    durationLabel: finalDurationLabel,
    durationSec: finalDurationSec,
    transcriptPreview: transcriptPreview ? transcriptPreview.slice(0, 240) : undefined,
  });

  return {
    filePath: normalizedPath,
    mimeType: 'audio/mp4',
    ...(finalDurationLabel ? { durationLabel: finalDurationLabel } : {}),
    ...(finalDurationSec !== undefined ? { durationSec: finalDurationSec } : {}),
  };
}
