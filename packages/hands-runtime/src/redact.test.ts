import test from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED_PLACEHOLDER, hasPotentialSecret, redactSecrets } from './redact.js';

test('redactSecrets scrubs AWS, GitHub, OpenAI/Anthropic, Slack, Google, JWT, Bearer, URL creds, and PEM keys', () => {
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAtestkeymaterial1234567890',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const input = [
    'aws=AKIAIOSFODNN7EXAMPLE',
    'gh=ghp_1234567890abcdef1234567890abcdef1234',
    'pat=github_pat_11ABCDEFG0123456789_abcdefghijklmnop',
    'openai=sk-proj-abc123DEF456ghi789JKL012mno345',
    'slack=xoxb-123456789012-123456789012-AbCdEfGhIjKlMnOp',
    'google=AIzaSyA1234567890abcdefGHIJKLMN_opqrst',
    'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Authorization: Bearer super_secret_bearer_token_987654',
    'db=postgres://admin:S3cr3tPassw0rd!@db.internal:5432/app',
    'client_secret="a9F2kL8mN4pQ7rS1tU6vW3xY"',
    pem,
  ].join('\n');

  const out = redactSecrets(input);
  assert.equal(out.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(out.includes('ghp_1234567890abcdef'), false);
  assert.equal(out.includes('github_pat_11ABCDEFG'), false);
  assert.equal(out.includes('sk-proj-abc123'), false);
  assert.equal(out.includes('xoxb-123456789012'), false);
  assert.equal(out.includes('AIzaSyA1234567890'), false);
  assert.equal(out.includes('eyJhbGciOiJIUzI1NiIs'), false);
  assert.equal(out.includes('super_secret_bearer_token_987654'), false);
  assert.equal(out.includes('S3cr3tPassw0rd!'), false);
  assert.equal(out.includes('a9F2kL8mN4pQ7rS1tU6vW3xY'), false);
  assert.equal(out.includes('MIIEowIBAAKCAQEA'), false);
  assert.ok(out.includes(`Authorization: Bearer ${REDACTED_PLACEHOLDER}`));
  assert.ok(out.includes(`postgres://admin:${REDACTED_PLACEHOLDER}@db.internal:5432/app`));
  assert.equal(hasPotentialSecret(input), true);
});

test('redactSecrets preserves normal code and respects allowlist', () => {
  const safe = [
    'export const apiKey = process.env.OPENAI_API_KEY;',
    'const url = "https://example.com/v1/chat";',
    'const css = "sk-border-radius-small";',
  ].join('\n');

  assert.equal(redactSecrets(safe), safe);
  assert.equal(hasPotentialSecret(safe), false);

  const allowed = 'AKIAIOSFODNN7EXAMPLE';
  const text = `sample=${allowed}`;
  assert.equal(redactSecrets(text, { allowlist: [allowed] }), text);
});
