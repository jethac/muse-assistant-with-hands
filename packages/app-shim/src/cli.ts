#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import type { DriverMode, TurnStreamEvent } from '@muse-hands/shared';
import { AdbClient, DEFAULT_MUSE_PACKAGE } from './adb.js';
import { A11yBridgeDriver, DEFAULT_A11Y_PORT } from './driver-a11y.js';
import { AdbUiAutomatorDriver } from './driver-adb.js';
import type { EmulatorDriver } from './driver.js';
import { ShimEngine } from './engine.js';
import { loadSelectorRegistry } from './selectors.js';
import {
  createShimServer,
  DEFAULT_SHIM_HOST,
  DEFAULT_SHIM_PORT,
} from './server.js';

interface ParsedArgs {
  command: string;
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq >= 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, flags, positionals };
}

function getStringFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback?: string,
): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : fallback;
}

function getNumberFlag(
  flags: Record<string, string | boolean>,
  key: string,
  fallback: number,
): number {
  const v = flags[key];
  if (typeof v !== 'string') return fallback;
  const parsed = Number.parseInt(v, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function makeAuthHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function createDriver(
  mode: DriverMode,
  opts: { selectorsPath?: string; a11yPort: number },
): EmulatorDriver {
  if (mode === 'a11y-bridge') {
    return new A11yBridgeDriver({
      localPort: opts.a11yPort,
      remotePort: opts.a11yPort,
    });
  }
  return new AdbUiAutomatorDriver({
    selectorsPath: opts.selectorsPath,
  });
}

async function cmdServe(flags: Record<string, string | boolean>): Promise<void> {
  const host = getStringFlag(flags, 'host', process.env.MUSE_SHIM_HOST ?? DEFAULT_SHIM_HOST)!;
  const port = getNumberFlag(
    flags,
    'port',
    Number.parseInt(process.env.MUSE_SHIM_PORT ?? String(DEFAULT_SHIM_PORT), 10),
  );
  const serial = getStringFlag(flags, 'serial', process.env.MUSE_ADB_SERIAL ?? 'emulator-5554')!;
  const driverMode = (getStringFlag(
    flags,
    'driver',
    process.env.MUSE_DRIVER_MODE ?? 'adb-uiautomator',
  )!) as DriverMode;
  const token = getStringFlag(flags, 'token', process.env.MUSE_SHIM_TOKEN);
  const selectorsPath = getStringFlag(flags, 'selectors');
  const a11yPort = getNumberFlag(flags, 'a11y-port', DEFAULT_A11Y_PORT);
  const autoLaunchScrcpy = !flags['no-scrcpy'];
  const voiceOutputDir = getStringFlag(flags, 'voice-dir', process.env.MUSE_VOICE_DIR);
  const captureVoiceClips =
    flags['no-voice-capture'] ? false : process.env.MUSE_CAPTURE_VOICE !== '0';
  const longPressCopyEnabled =
    flags['no-longpress-copy'] ? false : process.env.MUSE_LONGPRESS_COPY !== '0';
  const attachMediaEnabled =
    flags['no-attach-media'] ? false : process.env.MUSE_ATTACH_MEDIA !== '0';

  const registry = loadSelectorRegistry(selectorsPath);
  const driver = createDriver(driverMode, { selectorsPath, a11yPort });

  try {
    await driver.connect(serial);
    console.error(`[muse-shim] Connected ${driverMode} to ${serial}`);
  } catch (err) {
    console.error(
      `[muse-shim] Warning: initial connect to ${serial} failed (${err instanceof Error ? err.message : String(err)}). Server will still start.`,
    );
  }

  const engine = new ShimEngine({
    driver,
    serial,
    selectorRegistry: registry,
    autoLaunchScrcpy,
    captureVoiceClips,
    longPressCopyEnabled,
    attachMediaEnabled,
    ...(voiceOutputDir ? { voiceOutputDir } : {}),
  });

  const handle = createShimServer({
    engine,
    host,
    port,
    authToken: token,
  });

  const url = await handle.start();
  console.error(`[muse-shim] Listening on ${url} (driver=${driverMode}, serial=${serial})`);

  const shutdown = async (): Promise<void> => {
    console.error('\n[muse-shim] Shutting down...');
    await handle.stop().catch(() => {});
    await driver.disconnect().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('unhandledRejection', (reason) => {
    console.error('[muse-shim] Unhandled promise rejection (non-fatal):', reason);
  });
}

async function cmdHealth(flags: Record<string, string | boolean>): Promise<void> {
  const url = getStringFlag(flags, 'url', process.env.MUSE_SHIM_URL ?? `http://${DEFAULT_SHIM_HOST}:${DEFAULT_SHIM_PORT}`)!;
  const token = getStringFlag(flags, 'token', process.env.MUSE_SHIM_TOKEN);
  const res = await fetch(`${url}/health`, {
    headers: makeAuthHeaders(token),
  });
  const body = await res.json();
  console.log(JSON.stringify(body, null, 2));
  if (!res.ok) process.exitCode = 1;
}

async function cmdInspect(flags: Record<string, string | boolean>): Promise<void> {
  const screenshot = Boolean(flags.screenshot);
  const outPath = getStringFlag(flags, 'out');
  const serial = getStringFlag(flags, 'serial');
  const url = getStringFlag(flags, 'url', process.env.MUSE_SHIM_URL ?? `http://${DEFAULT_SHIM_HOST}:${DEFAULT_SHIM_PORT}`)!;
  const token = getStringFlag(flags, 'token', process.env.MUSE_SHIM_TOKEN);

  let report: Record<string, unknown>;
  if (serial) {
    const driverMode = (getStringFlag(flags, 'driver', 'adb-uiautomator')!) as DriverMode;
    const selectorsPath = getStringFlag(flags, 'selectors');
    const a11yPort = getNumberFlag(flags, 'a11y-port', DEFAULT_A11Y_PORT);
    const driver = createDriver(driverMode, { selectorsPath, a11yPort });
    await driver.connect(serial);
    try {
      const engine = new ShimEngine({
        driver,
        serial,
        selectorRegistry: loadSelectorRegistry(selectorsPath),
      });
      report = (await engine.inspect({ screenshot })) as unknown as Record<string, unknown>;
    } finally {
      await driver.disconnect();
    }
  } else {
    const res = await fetch(`${url}/ui/inspect`, {
      method: 'POST',
      headers: makeAuthHeaders(token),
      body: JSON.stringify({ screenshot }),
    });
    if (!res.ok) {
      console.error(`HTTP ${res.status}: ${await res.text()}`);
      process.exitCode = 1;
      return;
    }
    report = (await res.json()) as Record<string, unknown>;
  }

  if (screenshot && typeof report.screenshotBase64 === 'string' && outPath) {
    writeFileSync(outPath, Buffer.from(report.screenshotBase64, 'base64'));
    report.screenshotSavedTo = outPath;
    delete report.screenshotBase64;
  }

  console.log(JSON.stringify(report, null, 2));
}

async function cmdChat(
  flags: Record<string, string | boolean>,
  positionals: string[],
): Promise<void> {
  const url = getStringFlag(flags, 'url', process.env.MUSE_SHIM_URL ?? `http://${DEFAULT_SHIM_HOST}:${DEFAULT_SHIM_PORT}`)!;
  const token = getStringFlag(flags, 'token', process.env.MUSE_SHIM_TOKEN);
  const sessionId = getStringFlag(flags, 'session', `cli_${Date.now()}`)!;
  const message = getStringFlag(flags, 'message', positionals.join(' '));
  if (!message) {
    console.error('Usage: muse-shim chat --message "..." [--session id] [--url http://127.0.0.1:7420]');
    process.exitCode = 1;
    return;
  }

  const sessRes = await fetch(`${url}/sessions`, {
    method: 'POST',
    headers: makeAuthHeaders(token),
    body: JSON.stringify({ sessionId, title: message.slice(0, 48) }),
  });
  if (!sessRes.ok) {
    console.error(`POST /sessions failed (${sessRes.status}): ${await sessRes.text()}`);
    process.exitCode = 1;
    return;
  }

  const turnRes = await fetch(`${url}/sessions/${encodeURIComponent(sessionId)}/turn`, {
    method: 'POST',
    headers: {
      ...makeAuthHeaders(token),
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({ text: message }),
  });
  if (!turnRes.ok || !turnRes.body) {
    console.error(`POST /turn failed (${turnRes.status}): ${await turnRes.text()}`);
    process.exitCode = 1;
    return;
  }

  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of turnRes.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const dataLine = frame
        .split(/\r?\n/)
        .find((l) => l.startsWith('data:'));
      if (!dataLine) continue;
      const event = JSON.parse(dataLine.slice(5).trim()) as TurnStreamEvent;
      if (event.type === 'turn.delta') {
        process.stdout.write(event.textDelta);
      } else if (event.type === 'turn.human_required') {
        console.error(`\n[human_required] ${event.reason}: ${event.message} (scrcpy=${event.scrcpyLaunched})`);
      } else if (event.type === 'turn.done') {
        console.error(`\n[done] capture=${event.captureMethod} duration=${event.durationMs}ms`);
      } else if (event.type === 'turn.error') {
        console.error(`\n[error] ${event.code}: ${event.message}`);
        process.exitCode = 1;
      }
    }
  }
}

async function cmdBootstrapAvd(flags: Record<string, string | boolean>): Promise<void> {
  const serial = getStringFlag(flags, 'serial', 'emulator-5554')!;
  const snapshot = getStringFlag(flags, 'snapshot');
  const a11yPort = getNumberFlag(flags, 'a11y-port', DEFAULT_A11Y_PORT);
  const dryRun = Boolean(flags['dry-run']);
  const forwardA11y = Boolean(flags['forward-a11y']);
  const adb = new AdbClient();

  const plan = [
    `adb=${adb.adbPath}`,
    `emulator=${adb.emulatorPath}`,
    `scrcpy=${adb.scrcpyPath}`,
    `serial=${serial}`,
    `disableAnimations=true`,
    `stayOn=true`,
    ...(forwardA11y ? [`forward=tcp:${a11yPort}->tcp:${a11yPort}`] : []),
    ...(snapshot ? [`saveSnapshot=${snapshot}`] : []),
  ];

  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, plan }, null, 2));
    return;
  }

  const devices = await adb.devices();
  const target = devices.find((d) => d.serial === serial);
  if (!target || target.state !== 'device') {
    console.error(`Target ${serial} not ready. Online devices:`, devices);
    process.exitCode = 1;
    return;
  }

  await adb.disableAnimations(serial);
  await adb.stayOn(serial, true);
  if (forwardA11y) {
    await adb.forward(serial, `tcp:${a11yPort}`, `tcp:${a11yPort}`);
  }
  const versionCode = await adb.getPackageVersionCode(serial, DEFAULT_MUSE_PACKAGE);
  let snapshotResult: string | undefined;
  if (snapshot) {
    snapshotResult = await adb.saveSnapshot(serial, snapshot);
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        serial,
        packageName: DEFAULT_MUSE_PACKAGE,
        versionCode,
        animationsDisabled: true,
        stayOn: true,
        a11yForwarded: forwardA11y ? a11yPort : null,
        snapshotSaved: snapshotResult ?? null,
      },
      null,
      2,
    ),
  );
}

function printHelp(): void {
  console.log(`muse-shim — Android emulator bridge daemon for Meta Muse (com.facebook.aura)

Commands:
  serve          Start localhost HTTP + SSE daemon (default 127.0.0.1:7420)
                 [--host 127.0.0.1] [--port 7420] [--serial emulator-5554]
                 [--driver adb-uiautomator|a11y-bridge] [--token <secret>]
                 [--selectors <path>] [--a11y-port 17420] [--no-scrcpy]
  health         Query GET /health on a running muse-shim daemon
                 [--url http://127.0.0.1:7420] [--token <secret>]
  inspect        Dump UI tree & selector match status (live or via daemon)
                 [--serial emulator-5554] [--driver ...] [--screenshot --out screen.png]
  chat           Send one prompt via POST /sessions + POST /sessions/:id/turn
                 --message "..." [--session id] [--url ...] [--token ...]
  bootstrap-avd  Disable animations, keep screen awake, optional a11y forward & snapshot
                 [--serial emulator-5554] [--snapshot muse-ready] [--forward-a11y] [--dry-run]
`);
}

async function main(): Promise<void> {
  const { command, flags, positionals } = parseCliArgs(process.argv.slice(2));
  switch (command) {
    case 'serve':
      await cmdServe(flags);
      break;
    case 'health':
      await cmdHealth(flags);
      break;
    case 'inspect':
      await cmdInspect(flags);
      break;
    case 'chat':
      await cmdChat(flags, positionals);
      break;
    case 'bootstrap-avd':
      await cmdBootstrapAvd(flags);
      break;
    case 'help':
    case '--help':
    case '-h':
      printHelp();
      break;
    default:
      console.error(`Unknown command: ${command}\n`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
