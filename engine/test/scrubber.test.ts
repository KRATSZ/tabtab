import { describe, expect, test } from "bun:test";
import { SecretScrubber } from "../src/scrubber";

const scrubber = new SecretScrubber();
describe("SecretScrubber", () => {
  test.each([
    "sk-proj-abcdEFGH987654321",
    "sk-ant-api03-abcdEFGH987654321",
    "ghp_abcdefABCDEF123456",
    "github_pat_abcdefABCDEF123456",
    "AKIAABCDEFGHIJKLMNOP",
    "xoxb-123456789012-abcdef",
    "https://hooks.slack.com/services/T000/B000/value",
    "Bearer weak-secret",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9qZWN0In0.c2ln",
    "-----BEGIN OPENSSH PRIVATE KEY-----\na low entropy key\n-----END OPENSSH PRIVATE KEY-----",
    "-----BEGIN PRIVATE KEY-----\nunfinished",
    'export SERVICE_PASSWORD="short\nmultiline value"',
    'export SERVICE_TOKEN="short\nunfinished multiline value',
    "my_SECRET='low entropy'",
    "TOKEN=small # comment",
    "KEY=aaaa",
    "A3Bw9XQ8qM73sTh5qJ1_vHFz8nK2",
  ])("redacts %s", secret => {
    const result = scrubber.scrub("Before\n" + secret + "\nAfter");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain(secret);
  });
  test("keeps ordinary keys and removes adjacent sensitive assignments", () => {
    expect(scrubber.scrub("MODE=local\nCheck the parser.")).toBe("MODE=local\nCheck the parser.");
    expect(scrubber.scrub("MODE=local PASSWORD=weak")).not.toContain("weak");
  });
});

test("recognizes quoted credentials, URL credentials, provider formats and the configured key", () => {
  const letters = "aB3".repeat(16);
  const configured = "private-fixture-passphrase";
  const source = [
    '{"api_key":"tiny-fixture","password":"pwd-fixture"}',
    'const cfg = { clientSecret: "js-fixture" };',
    "https://fixture-user:fixture-password@example.test/path",
    "npm_" + letters, "hf_" + letters, "AIza" + letters.slice(0, 35),
    "glpat-" + letters.slice(0, 20), "pypi-" + letters,
    "Authorization: Basic Zml4dHVyZTpwYXNz",
    "configured value " + configured,
  ].join("\n");
  const clean = new SecretScrubber(configured).scrub(source);
  for (const sample of ["tiny-fixture", "pwd-fixture", "js-fixture", "fixture-password",
                        "npm_", "hf_", "AIza", "glpat-", "pypi-", "Zml4dHVyZTpwYXNz", configured]) {
    expect(clean).not.toContain(sample);
  }
});

test("preserves ordinary compound identifiers, paths, code and common hexadecimal digests", () => {
  const code = [
    "if (publicKey === previousKey) updateAccessibilityConfiguration();",
    "useSyncExternalStoreWithSelector foo/bar/very-long-ordinary-file-name.ts",
    "primary_key=customer_id",
    "sha256 73d6f560a8eafb9959b79916cc436918d17c7985e640b734ee4a4ab3cc3178d17",
    "git 4b14fce8bc903b9e40ed7b70b5f89492dc68ab34"
  ].join("\n");
  expect(scrubber.scrub(code)).toBe(code);
});

test("redaction is idempotent for deterministic token and digest samples", () => {
  let state = 7;
  const generate = (alphabet: string, length: number) => Array.from({ length }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return alphabet[(state >>> 12) % alphabet.length];
  }).join("");
  for (let index = 0; index < 64; index++) {
    const token = "ghp_" + generate("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", 36);
    const hash = generate("abcdef0123456789", 40);
    const scrubbed = scrubber.scrub(token + " " + hash);
    expect(scrubbed).toBe("[REDACTED] " + hash);
    expect(scrubber.scrub(scrubbed)).toBe(scrubbed);
  }
});
