import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdbClient,
  parseAdbDevicesOutput,
  parseForegroundActivity,
  parseVersionCode,
  type ExecResult,
} from './adb.js';

describe('adb parsers', () => {
  it('parses adb devices -l output', () => {
    const out = [
      'List of devices attached',
      '* daemon started successfully',
      'emulator-5554          device product:sdk_gphone64_x86_64 model:sdk_gphone64_x86_64 device:emu64xa transport_id:1',
      '10.0.0.42:5555         offline transport_id:2',
      'serial-unauth          unauthorized',
    ].join('\n');

    const devices = parseAdbDevicesOutput(out);
    assert.equal(devices.length, 3);
    assert.deepEqual(devices[0], {
      serial: 'emulator-5554',
      state: 'device',
      product: 'sdk_gphone64_x86_64',
      model: 'sdk_gphone64_x86_64',
      device: 'emu64xa',
      transportId: '1',
    });
    assert.equal(devices[1]?.state, 'offline');
    assert.equal(devices[2]?.state, 'unauthorized');
  });

  it('parses versionCode from dumpsys package output', () => {
    const out = `
      Packages:
        Package [com.facebook.aura] (a1b2c3):
          versionCode=481002315 minSdk=29 targetSdk=35
          versionName=12.0.1
    `;
    assert.equal(parseVersionCode(out), 481002315);
    assert.equal(parseVersionCode('no version here'), null);
  });

  it('parses foreground package and activity across Android formats', () => {
    const focus =
      'mCurrentFocus=Window{123abc u0 com.facebook.aura/.MainActivity}';
    assert.deepEqual(parseForegroundActivity(focus), {
      packageName: 'com.facebook.aura',
      activity: 'com.facebook.aura.MainActivity',
    });

    const resumed =
      'topResumedActivity=ActivityRecord{abc u0 com.facebook.aura/com.aura.ChatActivity t42}';
    assert.deepEqual(parseForegroundActivity(resumed), {
      packageName: 'com.facebook.aura',
      activity: 'com.aura.ChatActivity',
    });
  });
});

describe('AdbClient wrappers', () => {
  it('invokes expected adb commands for bootstrap and file ops', async () => {
    const calls: string[][] = [];
    const adb = new AdbClient({
      adbPath: 'adb',
      execFn: async (_file, args): Promise<ExecResult> => {
        calls.push(args);
        if (args.includes('devices')) {
          return {
            stdout: Buffer.from(
              'List of devices attached\nemulator-5554 device transport_id:1\n',
            ),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.includes('package')) {
          return {
            stdout: Buffer.from('versionCode=12345 minSdk=29\n'),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.includes('displays')) {
          return {
            stdout: Buffer.from(
              'mCurrentFocus=Window{1 u0 com.facebook.aura/.MainActivity}\n',
            ),
            stderr: '',
            exitCode: 0,
          };
        }
        if (args.includes('screencap')) {
          return {
            stdout: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            stderr: '',
            exitCode: 0,
          };
        }
        return { stdout: Buffer.from('OK\n'), stderr: '', exitCode: 0 };
      },
    });

    const devs = await adb.devices();
    assert.equal(devs[0]?.serial, 'emulator-5554');

    const fg = await adb.getForegroundApp('emulator-5554');
    assert.equal(fg.packageName, 'com.facebook.aura');
    assert.equal(fg.versionCode, 12345);

    await adb.disableAnimations('emulator-5554');
    await adb.stayOn('emulator-5554', true);
    const snap = await adb.saveSnapshot('emulator-5554', 'muse-ready');
    assert.equal(snap, 'OK');

    const png = await adb.screencap('emulator-5554');
    assert.equal(png[0], 0x89);

    assert.ok(
      calls.some(
        (c) =>
          c.includes('window_animation_scale') && c.includes('0'),
      ),
    );
    assert.ok(calls.some((c) => c.includes('stayon') && c.includes('true')));
    assert.ok(
      calls.some(
        (c) => c.includes('snapshot') && c.includes('save') && c.includes('muse-ready'),
      ),
    );
  });
});
