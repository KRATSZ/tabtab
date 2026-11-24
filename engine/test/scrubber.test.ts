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
