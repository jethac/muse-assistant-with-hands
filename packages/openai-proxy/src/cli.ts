#!/usr/bin/env node
import process from 'node:process';
import { createOpenAiProxyServer } from './server.js';

interface CliArgs {
  host: string;
  port: number;
  shimUrl: string;
  shimToken?: string;
  authToken?: string;
  defaultModel: string;
  turnTimeoutMs: number;
  help: boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  let host = process.env.MUSE_PROXY_HOST ?? '127.0.0.1';
  let port = Number.parseInt(process.env.MUSE_PROXY_PORT ?? '7421', 10);
  let shimUrl = process.env.MUSE_SHIM_URL ?? 'http://127.0.0.1:7420';
  let shimToken = process.env.MUSE_SHIM_TOKEN;
  let authToken = process.env.MUSE_PROXY_AUTH_TOKEN;
  let defaultModel = process.env.MUSE_MODEL ?? 'meta-muse-spark';
  let turnTimeoutMs = Number.parseInt(process.env.MUSE_TURN_TIMEOUT_MS ?? '300000', 10);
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
      case '--shim-url':
        shimUrl = next();
        break;
      case '--shim-token':
        shimToken = next();
        break;
      case '--token':
        authToken = next();
        break;
      case '--model':
        defaultModel = next();
        break;
      case '--timeout-ms':
        turnTimeoutMs = Number.parseInt(next(), 10);
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  if (!Number.isInteger(turnTimeoutMs) || turnTimeoutMs <= 0) {
    throw new Error(`Invalid timeout-ms: ${turnTimeoutMs}`);
  }

  return {
    host,
    port,
    shimUrl,
    shimToken,
    authToken,
    defaultModel,
    turnTimeoutMs,
    help,
  };
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: muse-openai-proxy [options]',
      '',
      'Options:',
      '  --host <host>           Bind host (default: 127.0.0.1, env: MUSE_PROXY_HOST)',
      '  --port <port>           Bind port (default: 7421, env: MUSE_PROXY_PORT)',
      '  --shim-url <url>        muse-shim base URL (default: http://127.0.0.1:7420, env: MUSE_SHIM_URL)',
      '  --shim-token <token>    Bearer token for muse-shim (env: MUSE_SHIM_TOKEN)',
      '  --token <token>         Require Bearer token on proxy requests (env: MUSE_PROXY_AUTH_TOKEN)',
      '  --model <name>          Exposed model id (default: meta-muse-spark, env: MUSE_MODEL)',
      '  --timeout-ms <ms>       Turn timeout in milliseconds (default: 300000)',
      '  -h, --help              Show this help message',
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

  const server = createOpenAiProxyServer({
    host: args.host,
    port: args.port,
    shimUrl: args.shimUrl,
    shimToken: args.shimToken,
    authToken: args.authToken,
    defaultModel: args.defaultModel,
    turnTimeoutMs: args.turnTimeoutMs,
  });

  const info = await server.start();
  process.stdout.write(
    `[muse-openai-proxy] listening on ${info.url} (shim=${args.shimUrl}, model=${args.defaultModel}, auth=${args.authToken ? 'bearer' : 'off'})\n`,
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
    `[muse-openai-proxy] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
