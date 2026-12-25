#!/usr/bin/env node
import type { PermissionPolicy } from '@muse-hands/shared';
import { AcpServer } from './acp-server.js';
import {
  DEFAULT_MAX_PROMPT_CHARS_INLINE,
  DEFAULT_MAX_REPAIR_RETRIES,
  DEFAULT_MAX_TOOL_ROUNDS,
} from './loop.js';

function parsePolicy(raw: string | undefined): PermissionPolicy {
  if (raw === 'workspace-write' || raw === 'full-auto' || raw === 'strict') {
    return raw;
  }
  return 'strict';
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const lowered = raw.trim().toLowerCase();
  if (lowered === '0' || lowered === 'false' || lowered === 'no' || lowered === 'off') {
    return false;
  }
  return true;
}

function parseOptionalPort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || n > 65535) return undefined;
  return n;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

async function main(): Promise<void> {
  const shimBaseUrl = process.env.MUSE_SHIM_URL || 'http://127.0.0.1:7420';
  const shimBearerToken = process.env.MUSE_SHIM_TOKEN || undefined;
  const policy = parsePolicy(process.env.MUSE_PERMISSION_POLICY);
  const redactSecrets = parseBool(process.env.MUSE_REDACT_SECRETS, true);
  const permissionBrokerPort = parseOptionalPort(process.env.MUSE_ACP_PERMISSION_PORT);
  const permissionBrokerToken = process.env.MUSE_ACP_PERMISSION_TOKEN || undefined;

  const server = new AcpServer({
    input: process.stdin,
    output: process.stdout,
    shimBaseUrl,
    shimBearerToken,
    policy,
    redactSecrets,
    maxToolRounds: parsePositiveInt(
      process.env.MUSE_MAX_TOOL_ROUNDS,
      DEFAULT_MAX_TOOL_ROUNDS,
    ),
    maxRepairRetries: parsePositiveInt(
      process.env.MUSE_MAX_REPAIR_RETRIES,
      DEFAULT_MAX_REPAIR_RETRIES,
    ),
    maxPromptCharsInline: parsePositiveInt(
      process.env.MUSE_MAX_PROMPT_CHARS_INLINE,
      DEFAULT_MAX_PROMPT_CHARS_INLINE,
    ),
    permissionBrokerPort,
    permissionBrokerToken,
    checkShimHealthOnInit: true,
    logger: (msg) => {
      process.stderr.write(`[muse-hands-acp] ${msg}\n`);
    },
  });

  const shutdown = () => {
    void server.close().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await server.start();
}

main().catch((err) => {
  process.stderr.write(
    `[muse-hands-acp] fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
  );
  process.exit(1);
});
