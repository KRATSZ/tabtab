import type { CardMessage } from "./session-card";

export type CardSessionQuery = {
  sessionKey?: string;
  sessionTitle?: string;
  viewportText?: string;
  threadId?: string;
};
export type CardMatch = { status: "matched"; sessionId: string; sessionTitle?: string; path: string; home: string };
export type CardOther = { status: "unstarted"; sessionId?: string; sessionTitle?: string } | { status: "unmatched" };
export type CardSnapshot = CardMatch & { messages: CardMessage[]; mtimeMs: number };
export const unmatched = { status: "unmatched" } as const;

// Count distinct six-character fragments once. Ignore the title and window labels as evidence.
export function fragments(text: string, isLabel?: (part: string) => boolean) {
  const result = new Set<string>();
  for (const part of text.split(/[\r\n。！？!?；;]+/u)) {
    if (isLabel?.(part)) continue;
    const chars = Array.from(part.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ""));
    for (let i = 0; i + 6 <= chars.length; i++) result.add(chars.slice(i, i + 6).join(""));
  }
  return result;
}

export function viewportScore(visible: Set<string>, messages: CardMessage[]) {
  const hits = new Set<string>();
  for (const message of messages.slice(-24)) {
    for (const part of fragments(message.text.slice(-4_000))) {
      if (visible.has(part)) hits.add(part);
    }
  }
  return hits.size;
}

// Candidates arrive newest first. Recency limits I/O but must never decide a tie.
export async function visibleSession<T, R extends { messages: CardMessage[] }>(
  candidates: T[], visible: Set<string>, signal: AbortSignal, inspect: (item: T) => Promise<R | undefined>,
) {
  if (!visible.size) return;
  let best: R | undefined;
  let highest = 0, runnerUp = 0;
  for (const candidate of candidates.slice(0, 12)) {
    if (signal.aborted) return;
    const result = await inspect(candidate);
    if (!result) continue;
    const score = viewportScore(visible, result.messages);
    if (score > highest) {
      runnerUp = highest;
      highest = score;
      best = result;
    } else runnerUp = Math.max(runnerUp, score);
  }
  if (!signal.aborted && best && (!runnerUp || highest - runnerUp >= Math.max(2, highest * 0.2))) return best;
}
