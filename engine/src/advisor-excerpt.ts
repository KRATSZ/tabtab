/**
 * The advisor receives a role-tagged transcript that has already been scrubbed
 * and stripped of the Codex envelope.  Keep the excerpt code deliberately
 * local: it must never look up an older turn in order to make a tail look
 * complete.
 */

const EXCERPT_LIMIT = 1400;
const CARD_LIMIT = 460;
const TRUNCATION = "[…]";

type Role = "user" | "assistant";

type Turn = {
  role: Role;
  start: number;
  bodyStart: number;
  bodyEnd: number;
};

type Segment = {
  role?: Role;
  body: string;
  partial: boolean;
  clipped: boolean;
  turnIndex: number;
};

// A role is only a role when it starts a line.  This keeps a line such as
// "assistant: ..." inside a user code block from becoming a new message in
// the common case, while still accepting the formats emitted by Codex.
const roleLine = /^[ \t]*(user|assistant|助手)[ \t]*([:：])/gimu;

function roleName(value: string): Role | undefined {
  return value.toLowerCase() === "user" ? "user"
    : value.toLowerCase() === "assistant" || value === "助手" ? "assistant" : undefined;
}

function turnsOf(text: string): Turn[] {
  const found: { role: Role; start: number; bodyStart: number }[] = [];
  roleLine.lastIndex = 0;
  for (const match of text.matchAll(roleLine)) {
    const role = roleName(match[1]);
    if (!role) continue;
    found.push({ role, start: match.index, bodyStart: match.index + match[0].length });
  }

  return found.map((entry, index) => {
    const nextStart = found[index + 1]?.start ?? text.length;
    let bodyEnd = nextStart;
    // The newline which starts the next role line is a separator, not part of
    // the preceding message.  Remove only that separator; an earlier blank
    // line remains original message text.
    if (bodyEnd > entry.bodyStart && text[bodyEnd - 1] === "\n") {
      bodyEnd--;
      if (bodyEnd > entry.bodyStart && text[bodyEnd - 1] === "\r") bodyEnd--;
    }
    // A final newline is likewise transcript formatting in the normal Codex
    // output.  It is harmless to retain it, but omitting it avoids a role-only
    // looking blank line when the caller supplied a JSONL-style final newline.
    if (!found[index + 1] && bodyEnd > entry.bodyStart && text[bodyEnd - 1] === "\n") {
      bodyEnd--;
      if (bodyEnd > entry.bodyStart && text[bodyEnd - 1] === "\r") bodyEnd--;
    }
    return { ...entry, bodyEnd };
  });
}

function hasBody(text: string, start: number, end: number) {
  return /\S/u.test(text.slice(Math.max(0, start), Math.max(start, end)));
}

function dropRoleSeparator(body: string) {
  // cleanDialogue emits one space after the colon.  Removing that formatting
  // space keeps a canonical role prefix without changing any actual content.
  return /^[ \t]/u.test(body) ? body.slice(1) : body;
}

function bodyForTurn(text: string, turn: Turn, from: number) {
  const start = Math.max(turn.bodyStart, from);
  let body = text.slice(start, turn.bodyEnd);
  if (start <= turn.bodyStart) body = dropRoleSeparator(body);
  return body;
}

function renderSegment(segment: Segment) {
  if (!segment.role) return segment.body;
  const marker = segment.partial || segment.clipped ? `${TRUNCATION} ` : "";
  return `${segment.role}: ${marker}${segment.body}`;
}

function segmentFrom(text: string, turn: Turn, turnIndex: number, boundary: number): Segment | undefined {
  if (turn.bodyEnd <= boundary || !hasBody(text, Math.max(turn.bodyStart, boundary), turn.bodyEnd)) return;
  const partial = turn.start < boundary;
  const body = bodyForTurn(text, turn, partial ? boundary : turn.bodyStart);
  if (!/\S/u.test(body)) return;
  return {
    role: turn.role,
    body,
    partial,
    clipped: false,
    turnIndex,
  };
}

function preambleFrom(text: string, firstTurn: Turn, boundary: number): Segment | undefined {
  const end = firstTurn.start;
  const start = Math.max(0, boundary);
  if (end <= start) return;
  let body = text.slice(start, end);
  // The newline immediately before the first role is a separator, not part of
  // the untagged context line.  Keep any earlier blank lines as-is.
  if (body.endsWith("\n")) body = body.slice(0, -1);
  if (body.endsWith("\r")) body = body.slice(0, -1);
  if (!/\S/u.test(body)) return;
  return { body, partial: start > 0, clipped: false, turnIndex: -1 };
}

function assistantAfter(turns: Turn[], userIndex: number, text: string) {
  return turns.slice(userIndex + 1).some(turn => turn.role === "assistant" && hasBody(text, turn.bodyStart, turn.bodyEnd));
}

function completePrefixBeforeLatestUser(segments: Segment[], latestUserPosition: number) {
  const before = segments.slice(0, latestUserPosition);
  const broken = before.findIndex(segment => segment.partial);
  if (broken < 0) return before;
  // A cut-off old user and its following assistant broadcasts are one broken
  // pair.  Do not retain the assistant as an isolated result; resume at the
  // next complete user turn if there is one.
  const nextUser = before.findIndex((segment, index) => index > broken && segment.role === "user");
  return nextUser < 0 ? [] : before.slice(nextUser);
}

function latestUserIndex(turns: Turn[]) {
  return turns.findLastIndex(turn => turn.role === "user");
}

function trimToLimit(segments: Segment[], limit: number) {
  let output = segments.slice();
  const length = () => output.map(renderSegment).join("\n").length;

  // A role pair is useful context only when it remains intact.  Drop an old
  // complete pair before touching the latest user/assistant pair, but never
  // drop the first segment merely because a role prefix added a few units.
  const newestUser = output.findLastIndex(segment => segment.role === "user");
  const protectedCount = newestUser >= 0 ? output.length - newestUser : 1;
  const dropOldestContext = () => {
    const room = output.length - protectedCount;
    if (room <= 0) return;
    // Remove a whole old user turn and all contiguous assistant broadcasts.
    // This prevents an assistant-only fragment from surviving after its user
    // was discarded for the size bound.
    const nextUser = output.findIndex((segment, index) => index > 0 && segment.role === "user");
    const count = Math.min(room, nextUser > 0 ? nextUser : 1);
    output.splice(0, count);
  };
  while (output.length > protectedCount && length() > limit) dropOldestContext();

  // A marker is intentionally kept when content is removed from a segment.
  // Remove from the beginning of the oldest remaining body, which is still
  // inside the original tail and therefore cannot reintroduce private text.
  for (let index = 0; index < output.length && length() > limit; index++) {
    const segment = output[index];
    const over = length() - limit;
    const minimum = 1;
    const removable = Math.max(0, segment.body.length - minimum);
    if (!removable) continue;
    const remove = Math.min(removable, over);
    segment.body = segment.body.slice(remove);
    segment.clipped = true;
  }

  // Extremely fragmented input can contain more role prefixes than fit in a
  // card even with one code unit per body.  Drop the oldest segment, retaining
  // the latest visible role and never returning an isolated empty prefix.
  while (output.length > protectedCount && length() > limit) dropOldestContext();

  if (length() <= limit) return output.map(renderSegment).join("\n");

  // The latest single message itself may be longer than the budget.  Keep the
  // source tail, mark the cut, and leave its role explicit.
  const only = output.at(-1);
  if (!only) return "";
  const prefix = `${only.role}: ${TRUNCATION} `;
  const keep = Math.max(0, limit - prefix.length);
  only.body = only.body.slice(-keep);
  only.partial = true;
  only.clipped = false;
  return `${prefix}${only.body}`.slice(0, limit);
}

function canonicalSegments(text: string, boundary: number): Segment[] {
  const turns = turnsOf(text);
  const visibleTurns = turns.map((turn, index) => segmentFrom(text, turn, index, boundary)).filter(
    (segment): segment is Segment => Boolean(segment),
  );
  const preamble = turns[0] ? preambleFrom(text, turns[0], boundary) : undefined;
  const visible = preamble ? [preamble, ...visibleTurns] : visibleTurns;
  if (!visible.length) return [];

  const userIndex = latestUserIndex(turns);
  if (userIndex < 0) {
    // No user is visible or recoverable.  Assistant-only context is valid, but
    // it must stay assistant-only; never synthesize a user turn.
    const first = visible.findIndex(segment => segment.turnIndex >= 0);
    return first >= 0 ? visible.slice(first) : [];
  }

  const answered = assistantAfter(turns, userIndex, text);
  if (!answered) {
    // Keep complete earlier turns as context, but stop at the newest user.
    // The compact card will spotlight that user; no assistant after it is
    // allowed to be borrowed as its answer.
    const latestVisible = visible.findIndex(segment => segment.turnIndex === userIndex);
    if (latestVisible < 0) return [];
    const before = completePrefixBeforeLatestUser(visible, latestVisible);
    return [...before, visible[latestVisible]];
  }

  const latestVisible = visible.findIndex(segment => segment.turnIndex === userIndex);
  if (latestVisible < 0) {
    // The user body is entirely before the tail.  Keep only its later assistant
    // result, with no fabricated user text.
    return visible.filter(segment => segment.turnIndex > userIndex);
  }

  // For a short transcript retain all complete recent turns.  For a bounded
  // tail, remove only the broken old lead and retain the latest pair plus any
  // complete turns that still fit; trimToLimit will discard older ones if
  // necessary.
  const tail = visible.slice(latestVisible);
  // Only the first visible segment can be a cut-off old turn.  Drop that
  // fragment, but retain complete earlier turns for short/multi-turn
  // dialogues; the size pass below removes them only when the bound requires
  // it.  The latest user segment is never treated as an old fragment.
  const before = completePrefixBeforeLatestUser(visible, latestVisible);
  return [...before, ...tail];
}

/**
 * Keep a role-aware, privacy-safe tail of a scrubbed Codex dialogue.
 *
 * The boundary is calculated before any whitespace cleanup and is measured by
 * JavaScript's UTF-16 `length`, matching the old `slice(-1400)` contract.
 */
export function currentExcerpt(cleanScrubbedDialogue: string): string {
  if (!cleanScrubbedDialogue || !/\S/u.test(cleanScrubbedDialogue)) return "";
  const boundary = Math.max(0, cleanScrubbedDialogue.length - EXCERPT_LIMIT);
  const turns = turnsOf(cleanScrubbedDialogue);
  if (!turns.length) return cleanScrubbedDialogue.slice(boundary);

  const segments = canonicalSegments(cleanScrubbedDialogue, boundary);
  if (!segments.length) return "";
  return trimToLimit(segments, EXCERPT_LIMIT);
}

const wrapperLine = /^(?:\s*(?:files mentioned by the user|image attachment|opening_goal|environment_context|system|developer|tool|function|result)\s*[:：]?|\s*<\/?(?:environment_context|system|developer|tool|function|result|message)[^>]*>\s*)$/iu;
const sensitiveValue = /(?:\b(?:api[_ -]?key|token|secret|password|passwd|authorization|bearer)\b|密码|口令|密钥|令牌|凭据)\s*[=:：]\s*[^\s,，;；]+|\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b|\b1[3-9]\d{9}\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/giu;
const pathOrUrl = /(?:https?:\/\/|(?:\/Users\/|\/home\/|[A-Za-z]:\\|~\/))[^\s]+/giu;

function safeCardText(input: string) {
  return input
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .filter(line => !wrapperLine.test(line) && !/<\/?(?:environment_context|system|developer|tool|function|result|message)\b[^>]*>/iu.test(line))
    .join("\n")
    .replace(sensitiveValue, "")
    .replace(pathOrUrl, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function clipCardText(text: string, limit: number) {
  if (text.length <= limit) return text;
  if (limit <= TRUNCATION.length + 1) return text.slice(0, limit);
  const head = Math.max(1, Math.floor((limit - TRUNCATION.length - 2) * 0.55));
  const tail = Math.max(1, limit - head - TRUNCATION.length - 2);
  return `${text.slice(0, head).trimEnd()} ${TRUNCATION} ${text.slice(-tail).trimStart()}`.slice(0, limit);
}

/**
 * Reduce an excerpt to the last useful question/answer for the compact card.
 * This intentionally does not consult project files, thread history, or any
 * other context.
 */
export function compactExcerptForCard(excerpt: string): string {
  if (!excerpt) return "";
  const text = excerpt.replace(/\r\n?/gu, "\n");
  const turns = turnsOf(text);
  if (!turns.length) return clipCardText(safeCardText(text), CARD_LIMIT);

  const userIndex = latestUserIndex(turns);
  let userText = "";
  let assistantText = "";
  if (userIndex >= 0) {
    userText = safeCardText(text.slice(turns[userIndex].bodyStart, turns[userIndex].bodyEnd));
    const assistants = turns.slice(userIndex + 1)
      .filter(turn => turn.role === "assistant")
      .map(turn => safeCardText(text.slice(turn.bodyStart, turn.bodyEnd)))
      .filter(Boolean);
    // The final assistant broadcast is the answer closest to the handoff.  A
    // new unanswered user deliberately leaves assistantText empty.
    assistantText = assistants.at(-1) ?? "";
  } else {
    assistantText = turns.filter(turn => turn.role === "assistant")
      .map(turn => safeCardText(text.slice(turn.bodyStart, turn.bodyEnd)))
      .filter(Boolean).at(-1) ?? "";
  }

  const parts: string[] = [];
  if (userText) parts.push(`你问：${clipCardText(userText, assistantText ? 190 : CARD_LIMIT - 3)}`);
  if (assistantText) {
    const used = parts.join("\n").length;
    const room = Math.max(0, CARD_LIMIT - used - (parts.length ? 1 : 0) - 5);
    if (room > 0) parts.push(`上次回复：${clipCardText(assistantText, room)}`);
  }
  return parts.join("\n").slice(0, CARD_LIMIT);
}

