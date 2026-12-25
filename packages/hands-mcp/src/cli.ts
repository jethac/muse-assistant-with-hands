#!/usr/bin/env node
import process from 'node:process';
import type { PermissionPolicy } from '@muse-hands/shared';
import { createHandsMcpServer } from './server.js';

interface CliArgs {
  host: string;
  port: number;
  workspaceRoot: string;
  authToken?: string;
  policy: PermissionPolicy;
  permissionUrl?: string;
  sessionId?: string;
  redactSecrets: boolean;
  help: boolean;
}

const VALID_POLICIES = new Set<PermissionPolicy>(['strict', 'workspace-write', 'full-auto']);

function parseCliArgs(argv: string[]): CliArgs {
  let host = process.env.MUSE_MCP_HOST ?? '127.0.0.1';
  let port = Number.parseInt(process.env.MUSE_MCP_PORT ?? '7422', 10);
  let workspaceRoot = process.env.MUSE_WORKSPACE_ROOT ?? process.cwd();
  let authToken = process.env.MUSE_MCP_AUTH_TOKEN;
  let policyRaw = process.env.MUSE_PERMISSION_POLICY ?? 'strict';
  let permissionUrl = process.env.MUSE_ACP_PERMISSION_URL;
  let sessionId = process.env.MUSE_SESSION_ID;
  let redactSecrets = process.env.MUSE_REDACT_SECRETS !== '0';
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      i += 1;
      return value;
    };

    switch (arg) {
      case '--help':
      case '-h':
        help = true;
        break;
      case '--host':
        host = next();
        break;
      case '--port':
        port = Number.parseInt(next(), 10);
        break;
      case '--workspace':
      case '--cwd':
        workspaceRoot = next();
        break;
      case '--token':
        authToken = next();
        break;
      case '--policy':
        policyRaw = next();
        break;
      case '--permission-url':
        permissionUrl = next();
        break;
      case '--session-id':
        sessionId = next();
        break;
      case '--no-redact':
        redactSecrets = false;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  if (!VALID_POLICIES.has(policyRaw as PermissionPolicy)) {
    throw new Error(
      `Invalid policy "${policyRaw}". Expected strict, workspace-write, or full-auto.`,
    );
  }

  return {
    host,
    port,
    workspaceRoot,
    authToken,
    policy: policyRaw as PermissionPolicy,
    permissionUrl,
    sessionId,
    redactSecrets,
    help,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: muse-hands-mcp [options]',
      '',
      'Options:',
      '  --host <host>              Bind host (default: 127.0.0.1, env: MUSE_MCP_HOST)',
      '  --port <port>              Bind port (default: 7422, env: MUSE_MCP_PORT)',
      '  --workspace <path>         Active workspace root (default: cwd, env: MUSE_WORKSPACE_ROOT)',
      '  --token <token>            Require Bearer token auth (env: MUSE_MCP_AUTH_TOKEN)',
      '  --policy <policy>          strict | workspace-write | full-auto (default: strict)',
      '  --permission-url <url>     ACP permission broker URL (env: MUSE_ACP_PERMISSION_URL)',
      '  --session-id <id>          Initial T3 Code session ID (env: MUSE_SESSION_ID)',
      '  --no-redact                Disable secret redaction filter',
      '  -h, --help                 Show this help message',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const server = createHandsMcpServer({
    host: args.host,
    port: args.port,
    workspaceRoot: args.workspaceRoot,
    authToken: args.authToken,
    policy: args.policy,
    permissionUrl: args.permissionUrl,
    sessionId: args.sessionId,
    redactSecrets: args.redactSecrets,
  });

  const info = await server.start();
  process.stdout.write(
    `[muse-hands-mcp] listening on ${info.mcpUrl} (workspace=${args.workspaceRoot}, policy=${args.policy}, auth=${args.authToken ? 'bearer' : 'off'}, broker=${args.permissionUrl ? args.permissionUrl : 'none'})\n`,
  );

  const shutdown = (): void => {
    void server.close().finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `[muse-hands-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
