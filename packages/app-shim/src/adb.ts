import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export interface ExecResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export type ExecFn = (
  file: string,
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<ExecResult>;

export interface AdbDevice {
  serial: string;
  state: 'device' | 'offline' | 'unauthorized' | 'recovery' | 'unknown';
  product?: string;
  model?: string;
  device?: string;
  transportId?: string;
}

export interface ForegroundAppInfo {
  packageName: string;
  activity: string;
  versionCode: number | null;
}

export interface ScrcpyLaunchResult {
  launched: boolean;
  pid?: number;
  command?: string;
  error?: string;
}

export interface ScrcpyOptions {
  title?: string;
  scrcpyPath?: string;
  extraArgs?: string[];
}

export interface AdbOptions {
  adbPath?: string;
  emulatorPath?: string;
  scrcpyPath?: string;
  execFn?: ExecFn;
  timeoutMs?: number;
}

export const DEFAULT_MUSE_PACKAGE = 'com.facebook.aura';
export const DEFAULT_REMOTE_ATTACHMENT_DIR = '/sdcard/Download/muse_bridge';
export const KEYCODE_PASTE = 279;

const defaultExecFn: ExecFn = (file, args, options) =>
  new Promise<ExecResult>((resolve) => {
    execFile(
      file,
      args,
      {
        encoding: 'buffer',
        maxBuffer: 32 * 1024 * 1024,
        timeout: options?.timeoutMs ?? 20_000,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout)
          ? stdout
          : Buffer.from(stdout ?? '', 'utf8');
        const errText = Buffer.isBuffer(stderr)
          ? stderr.toString('utf8')
          : String(stderr ?? '');

        if (err) {
          const code =
            typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? ((err as unknown as { code: number }).code)
              : 1;
          resolve({
            stdout: outBuf,
            stderr: errText || err.message,
            exitCode: code,
          });
          return;
        }
        resolve({ stdout: outBuf, stderr: errText, exitCode: 0 });
      },
    );
  });

function getSdkRoots(): string[] {
  const roots: string[] = [];
  if (process.env.ANDROID_HOME) roots.push(process.env.ANDROID_HOME);
  if (process.env.ANDROID_SDK_ROOT) roots.push(process.env.ANDROID_SDK_ROOT);
  if (process.env.LOCALAPPDATA) {
    roots.push(path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'));
  }
  if (process.env.HOME) {
    roots.push(path.join(process.env.HOME, 'Android', 'Sdk'));
    roots.push(path.join(process.env.HOME, 'Library', 'Android', 'sdk'));
  }
  return [...new Set(roots)];
}

function findOnPath(candidates: string[]): string | null {
  const pathEnv = process.env.PATH ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const dir of pathEnv.split(sep)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    for (const name of candidates) {
      const full = path.join(trimmed, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function locateAdb(overridePath?: string): string {
  if (overridePath && existsSync(overridePath)) return overridePath;
  if (process.env.ADB_PATH && existsSync(process.env.ADB_PATH)) {
    return process.env.ADB_PATH;
  }

  const exeNames = process.platform === 'win32' ? ['adb.exe', 'adb'] : ['adb'];
  for (const root of getSdkRoots()) {
    for (const exe of exeNames) {
      const candidate = path.join(root, 'platform-tools', exe);
      if (existsSync(candidate)) return candidate;
    }
  }

  return findOnPath(exeNames) ?? (process.platform === 'win32' ? 'adb.exe' : 'adb');
}

export function locateEmulator(overridePath?: string): string {
  if (overridePath && existsSync(overridePath)) return overridePath;
  if (process.env.EMULATOR_PATH && existsSync(process.env.EMULATOR_PATH)) {
    return process.env.EMULATOR_PATH;
  }

  const exeNames =
    process.platform === 'win32' ? ['emulator.exe', 'emulator'] : ['emulator'];
  for (const root of getSdkRoots()) {
    for (const exe of exeNames) {
      const candidate = path.join(root, 'emulator', exe);
      if (existsSync(candidate)) return candidate;
    }
  }

  return (
    findOnPath(exeNames) ?? (process.platform === 'win32' ? 'emulator.exe' : 'emulator')
  );
}

export function locateScrcpy(overridePath?: string): string {
  if (overridePath && existsSync(overridePath)) return overridePath;
  if (process.env.SCRCPY_PATH && existsSync(process.env.SCRCPY_PATH)) {
    return process.env.SCRCPY_PATH;
  }

  const exeNames =
    process.platform === 'win32' ? ['scrcpy.exe', 'scrcpy'] : ['scrcpy'];
  const onPath = findOnPath(exeNames);
  if (onPath) return onPath;

  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const wingetCandidate = path.join(
      process.env.LOCALAPPDATA,
      'Microsoft',
      'WinGet',
      'Links',
      'scrcpy.exe',
    );
    if (existsSync(wingetCandidate)) return wingetCandidate;
  }

  return process.platform === 'win32' ? 'scrcpy.exe' : 'scrcpy';
}

export function parseAdbDevicesOutput(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0]!;
    const rawState = parts[1]!;
    const knownStates = new Set([
      'device',
      'offline',
      'unauthorized',
      'recovery',
    ]);
    const state = knownStates.has(rawState)
      ? (rawState as AdbDevice['state'])
      : 'unknown';

    const device: AdbDevice = { serial, state };
    for (const token of parts.slice(2)) {
      const idx = token.indexOf(':');
      if (idx <= 0) continue;
      const key = token.slice(0, idx);
      const value = token.slice(idx + 1);
      if (key === 'product') device.product = value;
      else if (key === 'model') device.model = value;
      else if (key === 'device') device.device = value;
      else if (key === 'transport_id') device.transportId = value;
    }
    devices.push(device);
  }
  return devices;
}

export function parseVersionCode(dumpsysOutput: string): number | null {
  const match = /\bversionCode=(\d+)\b/.exec(dumpsysOutput);
  if (!match) return null;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseForegroundActivity(output: string): {
  packageName: string;
  activity: string;
} {
  // Modern Android (10-16): mCurrentFocus, topResumedActivity, mResumedActivity, ResumedActivity
  const patterns = [
    /mCurrentFocus=Window\{[^\s}]+\s+[^\s}]+\s+([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)\}/,
    /mFocusedApp=ActivityRecord\{[^\s}]+\s+[^\s}]+\s+([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/,
    /topResumedActivity=ActivityRecord\{[^\s}]+\s+[^\s}]+\s+([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/,
    /mResumedActivity:\s*ActivityRecord\{[^\s}]+\s+[^\s}]+\s+([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/,
    /ResumedActivity:\s*ActivityRecord\{[^\s}]+\s+[^\s}]+\s+([a-zA-Z0-9._]+)\/([a-zA-Z0-9._$]+)/,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (m) {
      const pkg = m[1]!;
      const rawAct = m[2]!;
      const activity = rawAct.startsWith('.') ? `${pkg}${rawAct}` : rawAct;
      return { packageName: pkg, activity };
    }
  }
  return { packageName: '', activity: '' };
}

function escapeAndroidShellInputText(text: string): string {
  // `input text` treats %s as space and parses shell metacharacters.
  return text
    .replace(/\\/g, '\\\\')
    .replace(/ /g, '%s')
    .replace(/(["'`$&|;()<>?*!#~])/g, '\\$1');
}

function escapePosixSingleQuoted(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

export class AdbClient {
  readonly adbPath: string;
  readonly emulatorPath: string;
  readonly scrcpyPath: string;
  private readonly execFn: ExecFn;
  private readonly timeoutMs: number;

  constructor(options: AdbOptions = {}) {
    this.adbPath = locateAdb(options.adbPath);
    this.emulatorPath = locateEmulator(options.emulatorPath);
    this.scrcpyPath = locateScrcpy(options.scrcpyPath);
    this.execFn = options.execFn ?? defaultExecFn;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  async run(args: string[], timeoutMs?: number): Promise<ExecResult> {
    return this.execFn(this.adbPath, args, {
      timeoutMs: timeoutMs ?? this.timeoutMs,
    });
  }

  async devices(): Promise<AdbDevice[]> {
    const res = await this.run(['devices', '-l']);
    if (res.exitCode !== 0) {
      throw new Error(`adb devices failed (${res.exitCode}): ${res.stderr}`);
    }
    return parseAdbDevicesOutput(res.stdout.toString('utf8'));
  }

  async shell(
    serial: string,
    command: string | string[],
    timeoutMs?: number,
  ): Promise<string> {
    const args = Array.isArray(command)
      ? ['-s', serial, 'shell', ...command]
      : ['-s', serial, 'shell', command];
    const res = await this.run(args, timeoutMs);
    if (res.exitCode !== 0) {
      throw new Error(
        `adb shell failed (${res.exitCode}): ${res.stderr || res.stdout.toString('utf8')}`,
      );
    }
    return res.stdout.toString('utf8');
  }

  async execOut(
    serial: string,
    args: string[],
    timeoutMs?: number,
  ): Promise<Buffer> {
    const res = await this.run(['-s', serial, 'exec-out', ...args], timeoutMs);
    if (res.exitCode !== 0) {
      throw new Error(`adb exec-out failed (${res.exitCode}): ${res.stderr}`);
    }
    return res.stdout;
  }

  async forward(
    serial: string,
    localSpec: string,
    remoteSpec: string,
  ): Promise<void> {
    const res = await this.run(['-s', serial, 'forward', localSpec, remoteSpec]);
    if (res.exitCode !== 0) {
      throw new Error(
        `adb forward ${localSpec} -> ${remoteSpec} failed (${res.exitCode}): ${res.stderr}`,
      );
    }
  }

  async removeForward(serial: string, localSpec: string): Promise<void> {
    await this.run(['-s', serial, 'forward', '--remove', localSpec]);
  }

  async push(
    serial: string,
    localPath: string,
    remotePath: string,
  ): Promise<string> {
    const res = await this.run(['-s', serial, 'push', localPath, remotePath]);
    if (res.exitCode !== 0) {
      throw new Error(`adb push failed (${res.exitCode}): ${res.stderr}`);
    }
    return remotePath;
  }

  async pull(
    serial: string,
    remotePath: string,
    localPath: string,
  ): Promise<void> {
    const res = await this.run(['-s', serial, 'pull', remotePath, localPath]);
    if (res.exitCode !== 0) {
      throw new Error(`adb pull failed (${res.exitCode}): ${res.stderr}`);
    }
  }

  async screencap(serial: string): Promise<Buffer> {
    return this.execOut(serial, ['screencap', '-p']);
  }

  async getPackageVersionCode(
    serial: string,
    packageName = DEFAULT_MUSE_PACKAGE,
  ): Promise<number | null> {
    const res = await this.run([
      '-s',
      serial,
      'shell',
      'dumpsys',
      'package',
      packageName,
    ]);
    if (res.exitCode !== 0) return null;
    return parseVersionCode(res.stdout.toString('utf8'));
  }

  async getForegroundApp(
    serial: string,
    targetPackage = DEFAULT_MUSE_PACKAGE,
  ): Promise<ForegroundAppInfo> {
    let parsed = { packageName: '', activity: '' };

    try {
      const winOut = await this.shell(serial, ['dumpsys', 'window', 'displays']);
      parsed = parseForegroundActivity(winOut);
    } catch {
      // Fallback below
    }

    if (!parsed.packageName) {
      try {
        const actOut = await this.shell(serial, [
          'dumpsys',
          'activity',
          'activities',
        ]);
        parsed = parseForegroundActivity(actOut);
      } catch {
        // Leave empty
      }
    }

    const versionCode =
      parsed.packageName === targetPackage
        ? await this.getPackageVersionCode(serial, targetPackage)
        : await this.getPackageVersionCode(serial, targetPackage);

    return {
      packageName: parsed.packageName,
      activity: parsed.activity,
      versionCode,
    };
  }

  async disableAnimations(serial: string): Promise<void> {
    await this.shell(serial, [
      'settings',
      'put',
      'global',
      'window_animation_scale',
      '0',
    ]);
    await this.shell(serial, [
      'settings',
      'put',
      'global',
      'transition_animation_scale',
      '0',
    ]);
    await this.shell(serial, [
      'settings',
      'put',
      'global',
      'animator_duration_scale',
      '0',
    ]);
  }

  async stayOn(serial: string, enabled = true): Promise<void> {
    await this.shell(serial, [
      'svc',
      'power',
      'stayon',
      enabled ? 'true' : 'false',
    ]);
  }

  async saveSnapshot(serial: string, snapshotName: string): Promise<string> {
    const res = await this.run([
      '-s',
      serial,
      'emu',
      'avd',
      'snapshot',
      'save',
      snapshotName,
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `adb emu avd snapshot save failed (${res.exitCode}): ${res.stderr}`,
      );
    }
    return res.stdout.toString('utf8').trim();
  }

  async launchApp(
    serial: string,
    packageName = DEFAULT_MUSE_PACKAGE,
  ): Promise<void> {
    await this.shell(serial, [
      'monkey',
      '-p',
      packageName,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ]);
  }

  async tap(serial: string, x: number, y: number): Promise<void> {
    await this.shell(serial, [
      'input',
      'tap',
      String(Math.round(x)),
      String(Math.round(y)),
    ]);
  }

  async keyevent(serial: string, keycode: number): Promise<void> {
    await this.shell(serial, ['input', 'keyevent', String(keycode)]);
  }

  async inputText(serial: string, text: string): Promise<void> {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (line.length > 0) {
        const escaped = escapeAndroidShellInputText(line);
        await this.shell(serial, `input text ${escaped}`);
      }
      if (i < lines.length - 1) {
        await this.keyevent(serial, 66); // KEYCODE_ENTER
      }
    }
  }

  async setClipboard(serial: string, text: string): Promise<boolean> {
    // Android 13+ provides `cmd clipboard set-text <text>` on some builds.
    const quoted = escapePosixSingleQuoted(text);
    const res = await this.run([
      '-s',
      serial,
      'shell',
      `cmd clipboard set-text ${quoted}`,
    ]);
    if (res.exitCode === 0 && !/unknown command|exception|error/i.test(res.stderr)) {
      return true;
    }
    return false;
  }

  async readClipboard(serial: string): Promise<string> {
    const res = await this.run([
      '-s',
      serial,
      'shell',
      'cmd',
      'clipboard',
      'get-text',
    ]);
    if (res.exitCode !== 0) return '';
    const out = res.stdout.toString('utf8');
    if (/unknown command|exception|not found/i.test(out)) return '';
    return out.replace(/\r?\n$/, '');
  }

  async shareFile(
    serial: string,
    remotePath: string,
    mimeType: string,
    packageName = DEFAULT_MUSE_PACKAGE,
  ): Promise<void> {
    await this.shell(serial, [
      'am',
      'start',
      '-a',
      'android.intent.action.SEND',
      '-t',
      mimeType,
      '--eu',
      'android.intent.extra.STREAM',
      `file://${remotePath}`,
      '-p',
      packageName,
    ]);
  }

  async ensureRemoteDir(serial: string, remoteDir: string): Promise<void> {
    await this.shell(serial, ['mkdir', '-p', remoteDir]);
  }

  launchScrcpy(serial: string, options: ScrcpyOptions = {}): ScrcpyLaunchResult {
    const bin = locateScrcpy(options.scrcpyPath ?? this.scrcpyPath);
    const title = options.title ?? 'Muse Bridge (Action Required)';
    const args = [
      '-s',
      serial,
      '--window-title',
      title,
      ...(options.extraArgs ?? []),
    ];
    try {
      const child = spawn(bin, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      child.unref();
      return {
        launched: true,
        pid: child.pid,
        command: `${bin} ${args.join(' ')}`,
      };
    } catch (err) {
      return {
        launched: false,
        command: `${bin} ${args.join(' ')}`,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
