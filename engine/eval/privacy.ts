import { SecretScrubber } from "../src/scrubber";

const scrubber = new SecretScrubber(process.env.API_KEY);
const email = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const home = /(?:\/(?:Users|home)\/[^/\s"'<>:,;，。；：)}\]]+)(?=\/|[\s"'<>:,;，。；：)}\]]|$)/gu;
const otherTokens = /\b(?:[a-f\d]{32,}|(?:token|key)_[A-Za-z\d_-]{12,}|ya29\.[\w-]+)\b/giu;

export function redact(value: string) {
  return scrubber.scrub(value).replace(email, "[EMAIL]").replace(home, "~").replace(otherTokens, "[REDACTED]");
}
