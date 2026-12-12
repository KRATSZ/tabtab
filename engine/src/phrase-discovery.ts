import { createHash } from "node:crypto";

export const discoveryWindow = 30 * 24 * 60 * 60 * 1000;

export function phraseSentences(text: string) {
  const clean = text.replace(/\r\n?|[\u2028\u2029]/gu, "\n").replace(/[^\P{Cc}\n\t]/gu, " ");
  return clean.match(/[^\s][\s\S]*?(?:[。！？!?]+|\.(?=\s|$)|(?=\n|$))/gu)?.map(sentence => sentence.trim()) ?? [];
}

export function phraseFingerprint(text: string) {
  const characters = Array.from(text.toLowerCase().replace(/[\p{P}\s]/gu, ""));
  if (!characters.length) return "";
  const bigrams = new Set<string>();
  for (let index = 0; index < Math.max(1, characters.length - 1); index++) {
    const first = characters[index].codePointAt(0)!;
    const second = characters[index + 1]?.codePointAt(0) ?? -1;
    const hash = Math.imul(Math.imul(2166136261 ^ first, 16777619) ^ second, 16777619);
    bigrams.add((hash >>> 0).toString(16).padStart(8, "0"));
  }
  return [...bigrams].sort().join("");
}

export const fingerprintId = (fingerprint: string) => createHash("sha256").update(fingerprint, "hex").digest("hex");

export function phraseSimilarity(left: string, right: string) {
  if (!left || !right) return 0;
  if (left === right) return 1;
  // Each sorted hash occupies eight hex digits.
  let a = 0;
  let b = 0;
  let shared = 0;
  const total = (left.length + right.length) / 8;
  while (a < left.length && b < right.length) {
    const first = left.slice(a, a + 8);
    const second = right.slice(b, b + 8);
    if (first === second) shared++;
    if (first <= second) a += 8;
    if (second <= first) b += 8;
  }
  return shared / (total - shared);
}

export const similarPhrase = (left: string, right: string) => phraseSimilarity(left, right) >= 0.6;
