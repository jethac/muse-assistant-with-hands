export const REDACTED_PLACEHOLDER = '[REDACTED_SECRET]';

export interface RedactOptions {
  allowlist?: string[];
}

function shannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function looksHighEntropySecret(value: string, quoted: boolean): boolean {
  if (value.length < 16) return false;
  if (/^https?:\/\//i.test(value)) return false;
  if (value.includes(REDACTED_PLACEHOLDER)) return false;
  // Avoid redacting unquoted member/code references like `process.env.OPENAI_API_KEY`.
  if (!quoted && /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(value)) {
    return false;
  }
  // Require at least two character classes to reduce false positives on prose/placeholders.
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[+/=_-]/.test(value)) classes++;
  if (classes < 2) return false;
  return shannonEntropy(value) >= 3.3;
}

interface PatternRule {
  regex: RegExp;
  replace: (...args: string[]) => string;
}

const DIRECT_RULES: PatternRule[] = [
  // PEM private keys (RSA, EC, OPENSSH, generic PRIVATE KEY).
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // AWS access key IDs.
  {
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // GitHub classic and fine-grained PATs.
  {
    regex: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  {
    regex: /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // OpenAI / Anthropic / generic sk-* API keys.
  {
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: (match) => {
      // Avoid matching kebab-case CSS/identifier words lacking digits or uppercase entropy.
      if (!/[0-9]/.test(match) && !/[A-Z]/.test(match) && match.length < 28) {
        return match;
      }
      return REDACTED_PLACEHOLDER;
    },
  },
  // Slack tokens.
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // Google API keys.
  {
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // JWTs (header.payload.signature).
  {
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => REDACTED_PLACEHOLDER,
  },
  // Authorization: Bearer <token>
  {
    regex: /(Authorization\s*[:=]\s*Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED_PLACEHOLDER}`,
  },
  // Standalone Bearer <token>
  {
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
    replace: (_m, prefix) => `${prefix}${REDACTED_PLACEHOLDER}`,
  },
  // URL embedded credentials: scheme://user:pass@host
  {
    regex: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)([^@\s/]+)(@)/g,
    replace: (_m, prefix, _secret, at) => `${prefix}${REDACTED_PLACEHOLDER}${at}`,
  },
  // Labeled high-entropy key/value secrets (env vars, JSON, YAML, TOML).
  {
    regex:
      /(?<![A-Za-z0-9_])(["']?(?:aws_secret_access_key|api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?token|auth[_-]?token|secret|token|password|passwd)["']?\s*[:=]\s*["']?)([A-Za-z0-9/+_=.-]{16,})(["']?)/gi,
    replace: (match, prefix, value, suffix) => {
      const quoted =
        (prefix.endsWith('"') && suffix === '"') || (prefix.endsWith("'") && suffix === "'");
      if (!looksHighEntropySecret(value, quoted)) return match;
      return `${prefix}${REDACTED_PLACEHOLDER}${suffix}`;
    },
  },
];

/**
 * Scrub known credential patterns and labeled high-entropy secrets from text
 * before results leave the local workstation.
 */
export function redactSecrets(text: string, options: RedactOptions = {}): string {
  if (!text) return text;

  const allowlist = options.allowlist?.filter((s) => s.length > 0) ?? [];
  const saved: Array<{ token: string; value: string }> = [];

  let result = text;
  if (allowlist.length > 0) {
    allowlist.forEach((allowed, idx) => {
      const token = `\u0000__MUSE_ALLOW_${idx}__\u0000`;
      if (result.includes(allowed)) {
        saved.push({ token, value: allowed });
        result = result.split(allowed).join(token);
      }
    });
  }

  for (const rule of DIRECT_RULES) {
    result = result.replace(rule.regex, (...args) => rule.replace(...(args as string[])));
  }

  for (const entry of saved) {
    result = result.split(entry.token).join(entry.value);
  }

  return result;
}

/** Returns true if `redactSecrets(text)` modifies the input. */
export function hasPotentialSecret(text: string, options: RedactOptions = {}): boolean {
  return redactSecrets(text, options) !== text;
}
