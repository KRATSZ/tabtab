import { advise, type Question } from "./advisor";
import { createHash } from "node:crypto";
import { CodexAdapter, GitAdapter, activeAppId, extractIntentTriad, isTranscript, lastTurnChunk, transcriptTurns, watchStamp, type ContextAdapter, type ContextChunk, type SessionContext } from "./adapters";
import { SecretScrubber } from "./scrubber";
import { chatCompletionsURL, modelRequest, type CloudConfig } from "./config";
import { briefInstructions, briefInstructionsWithoutContinuation, cleanModelPrompts, genericTestPrompt, localBrief, parseModelBrief, parseVerification,
  pinDraftChain, recentIntentChunk, verificationInstructions, type BriefBody } from "./brief";
import { fileChainSteps } from "./chain";
import { honorsDraft, mergeDraftPriority, respectDraftConstraints } from "./draft-priority";
import type { MainlineStore } from "./mainline";
import { HabitStore } from "./habits";
import type { PromptLibrary } from "./library";
import type { Phrase, PhraseStore } from "./phrases";
import { readBriefStream } from "./brief-stream";
import { cardText, degradedCard, generateCard, sessionKind } from "./session-card";
import { lstat } from "node:fs/promises";

export interface Brief extends BriefBody {
  apply_mode: "continue" | "append";
  draft_id?: string;
  /** Date.now() milliseconds when the displayed status, suggestions or chain last changed. */
  updated_at: number;
  /** Echoed back when the request carried a sessionKey. */
  session_key?: string;
}

interface ComputeContext extends SessionContext {
  force?: boolean;
}

export const defaultDebounceMs = 800;
export const defaultPollMs = 800;
/** A watched entry nobody touched for this long stops polling on its own. */
export const idleTimeoutMs = 300_000;
/** Identical forced refreshes inside this window share the computation already in flight. */
const forceCoalesceMs = 1_000;
const viewportLimit = 4_000;

function isMatchedThread({ activeThreadId, threadMatch }: ContextChunk) {
  return Boolean(activeThreadId) && (threadMatch === "key" || threadMatch === "exact" || threadMatch === "loose");
}

function isUnlocatedThread({ activeThreadId, threadMatch }: ContextChunk) {
  return Boolean(activeThreadId) && threadMatch === "recent";
}

function sameWindow(left: SessionContext, right: SessionContext) {
  return left.sessionTitle === right.sessionTitle && left.appBundle === right.appBundle;
}

function renderChunk({ id, text, tasks }: ContextChunk) {
  return `[${id}]\n${text}` + (tasks?.length ? `\n未完成待办：\n${tasks.map(task => `- ${task}`).join("\n")}` : "");
}

export const modelContextLimit = 12_000;

const projectRecords = new Set(["roadmap", "chain_roadmap", "progress"]);
const hasDraft = (chunks: ContextChunk[]) => chunks.some(chunk => chunk.id === "draft" && chunk.text.trim());
const draftID = (text: string) => createHash("sha256").update(text).digest("hex");

export function withReplyContext(chunks: ContextChunk[], scrubber: SecretScrubber): ContextChunk[] {
  if (hasDraft(chunks)) return chunks;
  const thread = chunks.find(chunk => isTranscript(chunk.id) && isMatchedThread(chunk) && chunk.text.trim());
  if (!thread) return chunks;
  const text = scrubber.scrub(thread.recentDialogue || thread.text);
  const reply = thread.lastAssistant || transcriptTurns(text).findLast(turn => turn.startsWith("assistant: "))?.slice(11);
  const lastTurn = reply && lastTurnChunk(reply, scrubber);
  return [
    ...(lastTurn ? [lastTurn] : []),
    ...chunks.map(chunk => chunk === thread ? { ...thread, text } : chunk),
  ];
}

function contextPriority(chunk: ContextChunk, noDraft: boolean) {
  if (chunk.id === "verification_answer") return 11;
  if (chunk.id === "target_app") return 10;
  if (chunk.id === "intent_triadic") return 6.5;
  if (noDraft) {
    if (chunk.id === "last_turn") return 6;
    if (chunk.id === "recent_intent") return 5.5;
    if (isTranscript(chunk.id) && isMatchedThread(chunk)) return 5;
    if (projectRecords.has(chunk.id)) return -1;
  }
  if (isUnlocatedThread(chunk)) return 0;
  switch (chunk.id) {
    case "draft": return 8;
    case "viewport": return 7;
    case "recent_intent": return 6;
    case "recent_changes": return 5;
    case "git": return 3;
    case "roadmap":
    case "chain_roadmap":
    case "habits": return 1;
    default: return isMatchedThread(chunk) ? 4 : 2;
  }
}

export type SuggestionSurface = "coding" | "chat";

export function suggestionSurface(session: SessionContext): SuggestionSurface | undefined {
  const app = activeAppId(session);
  if (app === "deepseek-harness") return "chat";
  if (app || /(?:terminal|iterm2|ghostty|wezterm|vscode|zed)/iu.test(session.appBundle ?? "")) return "coding";
}

const surfaceGuidance = {
  coding: "目标是 Codex、终端或编辑器里的编程助手。结合当前任务，点明已知的文件、函数或报错，给出一个可验收的交付要求，例如运行上下文已有的测试命令并列出失败项，或提交可运行代码和改动文件。保留精确名称；上下文没给的路径、函数、命令和报错不得臆造。讨论、查资料或看产物时按用户眼前的任务来写。",
  chat: "目标是 DeepSeek 这类聊天输入框。交代当前问题相关的背景或限制，明确答案该怎样交付，例如比较表、逐步说明、修改后的段落或带出处的核查结果。只用已知背景，不凭空添项目路径、函数或命令。",
} as const;

export function renderModelContext(chunks: ContextChunk[]) {
  const noDraft = !hasDraft(chunks);
  const parts = chunks.filter(chunk => chunk.text.trim() || chunk.tasks?.length)
    .map(chunk => ({ chunk, rendered: renderChunk(chunk) }));
  if (noDraft) {
    const rank = (id: string) => ({ viewport: 0, intent_triadic: 1, last_turn: 2, recent_intent: 3 }[id]
      ?? (projectRecords.has(id) ? 5 : 4));
    parts.sort((a, b) => rank(a.chunk.id) - rank(b.chunk.id));
  }
  let remaining = modelContextLimit;
  for (const part of [...parts].sort((a, b) => contextPriority(b.chunk, noDraft) - contextPriority(a.chunk, noDraft))) {
    const separator = remaining === modelContextLimit ? 0 : 2;
    const budget = remaining - separator;
    if (budget <= part.chunk.id.length + 4) {
      part.rendered = "";
      continue;
    }
    if (part.rendered.length > budget) {
      part.rendered = part.rendered.slice(0, budget - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd() + "…";
    }
    remaining -= part.rendered.length + separator;
  }
  return parts.map(part => part.rendered).filter(Boolean).join("\n\n");
}

/** Session-scoped cache key: without a sessionKey the plain repo path is the default entry. */
export function cacheKey(repo: string, sessionKey?: string) {
  return sessionKey ? repo + "\u0000" + sessionKey : repo;
}

function promptKey(prompts: string[]) {
  return JSON.stringify([...prompts].sort());
}

type Pending = { state: "pending"; session_key?: string; brief?: Brief };

type Entry = {
  repo: string;
  published?: Brief;
  partial?: Brief;
  refreshing?: boolean;
  stamp?: string;
  timer?: ReturnType<typeof setTimeout>;
  waitingForViewport?: boolean;
  draftPending?: boolean;
  keepWhileContinuing?: boolean;
  runningDraft?: boolean;
  runningAbort?: AbortController;
  dirty: boolean;
  watching: boolean;
  generation: number;
  lastActiveAt: number;
  startedAt: number;
  runningSignature?: string;
  session: SessionContext;
  signature: string;
};

const pending = ({ session: { sessionKey }, partial }: Entry): Pending => ({
  state: "pending", ...(sessionKey ? { session_key: sessionKey } : {}), ...(partial ? { brief: partial } : {}),
});

export class Precompute {
  private entries = new Map<string, Entry>();
  private scrubber: SecretScrubber;
  private poller?: ReturnType<typeof setInterval>;
  private polling = false;
  private closed = false;

  constructor(
    private adapters: ContextAdapter[],
    private cloud: CloudConfig = {},
    private debounceMs = defaultDebounceMs,
    pollMs = defaultPollMs,
    private fetcher: typeof fetch = fetch,
    private idleMs = idleTimeoutMs,
    private mainlines?: MainlineStore,
    private personalization: { habits?: HabitStore; library?: PromptLibrary; phrases?: PhraseStore } = {},
  ) {
    this.scrubber = new SecretScrubber(cloud.API_KEY);
    if (pollMs > 0) this.poller = setInterval(() => void this.poll(), pollMs);
  }

  advise(repo: string, ctx: SessionContext, project: ReturnType<MainlineStore["project"]>, question: Question, client: AbortSignal) {
    return advise(repo, ctx, project, question, this.adapters, this.cloud, this.scrubber, this.fetcher, client);
  }

  async readCard(repo: string, appBundle: string, threadId: string, client: AbortSignal) {
    const app = activeAppId({ appBundle });
    const adapter = this.adapters.find(item => item.id === app);
    if (!adapter?.cardSource) return { card: null };
    const sourceFor = adapter.cardSource.bind(adapter);
    const deadline = new AbortController();
    const signal = AbortSignal.any([client, deadline.signal]);
    const failure = { card: degradedCard() };
    const timer = setTimeout(() => deadline.abort(), 8_000);
    // Some providers ignore abort. Bound the RPC as well as cancelling the underlying fetch.
    const cancelled = new Promise<typeof failure>(resolve => {
      if (signal.aborted) resolve(failure);
      else signal.addEventListener("abort", () => resolve(failure), { once: true });
    });
    const read = async () => {
      signal.throwIfAborted();
      const source = await sourceFor(repo, threadId, signal);
      if (!source || sessionKind(source.path) !== (app === "codex" ? "codex" : "dsh")) return { card: null };
      const info = await lstat(source.path).catch(() => undefined);
      if (!info?.isFile() || info.nlink !== 1) return { card: null };
      const endpoint = chatCompletionsURL(this.cloud.BASE_URL);
      const key = this.cloud.API_KEY;
      const model = this.cloud.MODEL || this.cloud.COMPLETION_MODEL;
      const access = endpoint && key && model ? { cloud: this.cloud, endpoint, key, model } : null;
      const { card } = await generateCard(source.path, {
        home: source.home, access, signal, scrubber: this.scrubber, fetcher: this.fetcher,
      });
      // Never send paths, raw errors, model metadata or an unsanitized cache entry to the panel.
      if (card.degraded) return failure;
      return { card: { title: cardText(card.title, true), why: cardText(card.why), progress: cardText(card.progress) } };
    };
    try { return await Promise.race([read(), cancelled]); }
    catch { return failure; }
    finally { clearTimeout(timer); }
  }

  get(repo: string, ctx: ComputeContext = {}): { state: "ready"; brief: Brief } | Pending {
    const entry = this.entry(repo, ctx);
    this.apply(entry, ctx, ctx.force === true ? "force" : "none");
    if (ctx.force === true) return pending(entry);
    if (entry.partial) return pending(entry);
    if (entry.published && !entry.refreshing) return { state: "ready", brief: entry.published };
    if (!entry.runningAbort && !entry.timer) void this.compute(entry);
    return pending(entry);
  }

  /** Makes readers wait for a new computation, ignoring the debounce window. */
  refresh(repo: string, ctx: ComputeContext = {}): Pending {
    const entry = this.entry(repo, ctx);
    this.apply(entry, ctx, "refresh");
    return pending(entry);
  }

  cachedCompactBrief(repo: string, sessionKey?: string): string {
    const entry = this.entries.get(cacheKey(repo, sessionKey));
    return entry?.refreshing ? "" : entry?.published?.compact_brief ?? "";
  }

  watch(repo: string, ctx: ComputeContext = {}) {
    const entry = this.entry(repo, ctx);
    entry.watching = true;
    this.get(repo, ctx);
    return { watching: true };
  }

  unwatch(repo: string, sessionKey?: string) {
    const entry = this.entries.get(cacheKey(repo, sessionKey));
    if (entry) this.stopWatching(entry);
    return { watching: false };
  }

  isWatching(repo: string, sessionKey?: string) {
    return this.entries.get(cacheKey(repo, sessionKey))?.watching === true;
  }

  /** Diagnostic hook: the fingerprint that decides whether a watched repo (or chat draft) changed. */
  async fingerprintOf(repo: string, ctx: ComputeContext = {}) {
    return JSON.stringify([await this.fingerprint(repo, ctx), this.visibleText(ctx.draftText),
      this.viewportSignature(ctx), ctx.appBundle ?? ""]);
  }

  notifyChange(repo: string, sessionKey?: string) {
    if (this.closed) return;
    const entry = this.entry(repo, { sessionKey });
    this.notify(entry);
  }

  close() {
    this.closed = true;
    clearInterval(this.poller);
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
  }

  private stopWatching(entry: Entry) {
    entry.watching = false;
    this.clearTimer(entry);
  }

  private clearTimer(entry: Entry) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }

  private entry(repo: string, ctx: ComputeContext) {
    const key = cacheKey(repo, ctx.sessionKey);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        repo, dirty: false, watching: false, generation: 0,
        lastActiveAt: Date.now(), startedAt: 0, session: {}, signature: "",
      };
      this.entries.set(key, entry);
    }
    return entry;
  }

  /** Records the latest context while keeping the published brief visible during background work. */
  private apply(entry: Entry, ctx: ComputeContext, mode: "force" | "refresh" | "none") {
    entry.lastActiveAt = Date.now();
    const sameSession = sameWindow(entry.session, ctx);
    const rawDraft = ctx.draftText ?? "";
    const previousDraft = entry.session.draftText ?? "";
    const draftVersion = this.visibleText(rawDraft) ? draftID(rawDraft) : "";
    const previousVersion = this.visibleText(previousDraft) ? draftID(previousDraft) : "";
    const draftChanged = draftVersion !== previousVersion;
    entry.session = {
      sessionKey: ctx.sessionKey, sessionTitle: ctx.sessionTitle,
      appBundle: ctx.appBundle, viewportText: ctx.viewportText,
      ...(ctx.verificationAnswer && { verificationAnswer: ctx.verificationAnswer }),
      ...(ctx.supportsVerification && { supportsVerification: true }),
      ...(ctx.draftText !== undefined ? { draftText: ctx.draftText } : {}),
    };
    const signature = JSON.stringify([ctx.sessionKey ?? "", ctx.sessionTitle ?? "", ctx.appBundle ?? "",
      draftVersion, this.viewportSignature(ctx), this.visibleText(ctx.verificationAnswer), ctx.supportsVerification === true]);
    const changed = signature !== entry.signature;
    const switched = entry.signature !== "" && !sameSession;
    entry.signature = signature;
    if (switched) {
      entry.stamp = undefined;
      entry.draftPending = false;
      entry.keepWhileContinuing = false;
      if (draftChanged) entry.runningAbort?.abort();
    }
    if (draftChanged && !switched) {
      entry.draftPending = true;
      entry.keepWhileContinuing = mode !== "none" && Boolean(entry.published);
      if (mode !== "none") entry.refreshing = true;
      this.notify(entry, "draft");
    } else if (mode !== "none" || switched) {
      // An explicit refresh always recomputes; force may ride along with a run it already caused.
      this.invalidate(entry, mode === "force");
    } else if (changed && entry.runningDraft) {
      // Let the draft computation finish, then catch up with the newer viewport.
      entry.dirty = true;
    } else if (changed && entry.runningAbort && (!sameSession || entry.refreshing || !entry.published)) {
      // An initial or explicit read is already pending. Follow it with the latest context promptly.
      entry.partial = undefined;
      entry.generation++;
      entry.dirty = true;
    } else if (changed && (entry.runningAbort || entry.published || entry.timer)) {
      this.notify(entry, sameSession ? "viewport" : "filesystem");
    }
  }

  /**
   * Forces one new generation. A burst of identical forced refreshes inside the coalesce window is
   * already covered by the run that started less than a second ago, so it costs no extra work;
   * anything newer than that (or with a different session context) schedules exactly one follow-up.
   */
  private invalidate(entry: Entry, coalesce = false) {
    if (this.closed) return;
    if (coalesce && entry.runningAbort && entry.signature === entry.runningSignature
      && (entry.runningDraft || Date.now() - entry.startedAt < forceCoalesceMs)) {
      if (!entry.runningDraft || entry.draftPending) entry.refreshing = true;
      return;
    }
    entry.refreshing = true;
    entry.partial = undefined;
    entry.generation++;
    if (entry.runningAbort) {
      entry.dirty = true;
      return;
    }
    this.clearTimer(entry);
    void this.compute(entry);
  }

  private notify(entry: Entry, change: "filesystem" | "viewport" | "draft" = "filesystem") {
    const viewportOnly = change === "viewport";
    if (this.closed || (viewportOnly && entry.timer && !entry.waitingForViewport)) return;
    entry.partial = undefined;
    entry.generation++;
    entry.dirty = true;
    this.clearTimer(entry);
    entry.waitingForViewport = viewportOnly;
    if (change === "draft") {
      // The shell already debounces typing. Start even if an obsolete request is slow to abort.
      entry.runningAbort?.abort();
      void this.compute(entry);
      return;
    }
    // A background viewport read can miss the next shell poll. Coalesce viewport-only updates.
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (!entry.runningAbort) void this.compute(entry);
    }, viewportOnly ? this.debounceMs * 5 : this.debounceMs);
  }

  private async poll() {
    if (this.closed || this.polling) return;
    this.polling = true;
    try {
      const stamps = new Map<string, Promise<string>>();
      await Promise.all([...this.entries.values()].map(async entry => {
        if (!entry.watching) return;
        if (Date.now() - entry.lastActiveAt > this.idleMs) return this.stopWatching(entry);
        const session = entry.session;
        const stamp = await this.fingerprint(entry.repo, session, stamps).catch(() => undefined);
        if (this.closed || !entry.watching || stamp === undefined || !sameWindow(entry.session, session)) return;
        if (entry.stamp !== undefined && entry.stamp !== stamp) this.notify(entry);
        entry.stamp = stamp;
      }));
    } catch {
      // A later poll retries after transient filesystem errors.
    } finally {
      this.polling = false;
    }
  }

  private async fingerprint(repo: string, session: SessionContext, stamps = new Map<string, Promise<string>>()) {
    const parts = await Promise.all(this.adapters.map(async adapter => {
      const scope = adapter instanceof CodexAdapter ? [session.sessionKey, session.sessionTitle, session.appBundle] : [];
      const files = await Promise.all(adapter.watchPaths(repo).map(path => {
        const key = adapter.watchStamp ? JSON.stringify([adapter.id, repo, path, ...scope]) : path;
        const pendingStamp = stamps.get(key) ?? (adapter.watchStamp ? adapter.watchStamp(path, repo, session) : watchStamp(path));
        stamps.set(key, pendingStamp);
        return pendingStamp;
      }));
      return [files, adapter instanceof GitAdapter ? await adapter.fingerprint(repo) : ""];
    }));
    return JSON.stringify(parts);
  }

  private viewportSignature(session: SessionContext) {
    return this.scrubber.scrub(session.viewportText ?? "").replace(/\s+/gu, " ").trim();
  }

  private visibleText(text = "") {
    return this.scrubber.scrub(text.replace(/\r\n?/gu, "\n")).trim().slice(0, viewportLimit);
  }

  private async compute(entry: Entry) {
    if (this.closed) return;
    entry.dirty = false;
    entry.startedAt = Date.now();
    entry.runningSignature = entry.signature;
    const { generation, session, repo, draftPending, keepWhileContinuing } = entry;
    const controller = new AbortController();
    entry.runningAbort = controller;
    entry.runningDraft = draftPending;
    const isCurrent = () => !this.closed && !controller.signal.aborted && generation === entry.generation;
    try {
      if (entry.watching && entry.stamp === undefined) {
        const stamp = await this.fingerprint(repo, session).catch(() => undefined);
        if (!isCurrent()) return;
        entry.stamp ??= stamp;
      }
      const sources = this.adapters.map(adapter => Promise.resolve().then(() => adapter.collect(repo, session)));
      const git = this.cloud.API_KEY && this.adapters.find(adapter => adapter instanceof GitAdapter);
      if (git) sources.push(Promise.resolve().then(() => git.recentChanges(repo)));
      const collected = await Promise.allSettled(sources);
      if (!isCurrent()) return;
      const { chunks, primary, chainRoadmap } = this.order(collected, session);
      const chainChunks = chainRoadmap ? [...chunks, chainRoadmap] : chunks;
      const draft = chunks.find(chunk => chunk.id === "draft")?.text;
      const mode: Brief["apply_mode"] = draft ? "continue" : "append";
      const draftId = draft ? draftID(session.draftText ?? "") : undefined;
      let local: BriefBody | undefined;
      if (draftPending) {
        local = await this.fillBrief(repo, chunks, primary, chainChunks);
        if (!isCurrent()) return;
        if (!keepWhileContinuing) {
          entry.draftPending = false;
          this.publish(entry, local, session.sessionKey, Boolean(draft), mode, draftId);
        }
      }

      const cloud = await this.cloudBrief(
        repo, withReplyContext(chunks, this.scrubber), controller.signal, chainRoadmap,
        { verify: session.supportsVerification === true, surface: suggestionSurface(session), onPrompts: prompts => {
          if (!isCurrent()) return;
          const next = draft ? respectDraftConstraints(prompts, draft) : prompts;
          if (!next.length || (draft && !session.verificationAnswer && !honorsDraft({ next_prompts: next }, draft))) return;
          const previous = entry.partial ?? local ?? entry.published;
          entry.partial = {
            status_line: previous?.status_line ?? "", compact_brief: previous?.compact_brief ?? "",
            chain: previous?.chain, recap_note: previous?.recap_note,
            next_prompts: next, apply_mode: mode, updated_at: Date.now(),
            ...(draftId ? { draft_id: draftId } : {}),
            ...(session.sessionKey ? { session_key: session.sessionKey } : {}),
          };
        } },
      ).catch(() => undefined);
      if (!isCurrent()) return;
      // A terminated stream can still supply complete rows. The final response owns the metadata.
      const partial = entry.partial;
      entry.partial = undefined;
      let body = partial ?? local;
      if (!cloud && partial) {
        this.publish(entry, partial, session.sessionKey, Boolean(draft), mode, draftId);
      } else if (cloud || !local) {
        const candidate = cloud && draft
          ? { ...cloud.body, next_prompts: respectDraftConstraints(cloud.body.next_prompts, draft) }
          : cloud?.body;
        if (candidate?.verification) {
          body = draft ? pinDraftChain(candidate, draft) : candidate;
        } else if (draft && (!candidate?.next_prompts.length || (!session.verificationAnswer && !honorsDraft({
          next_prompts: candidate.next_prompts,
          chain: cloud?.hasExplicitCurrent ? candidate.chain : undefined,
        }, draft)))) {
          local ??= await this.fillBrief(repo, chunks, primary, chainChunks);
          body = mergeDraftPriority(local, candidate, draft);
        } else {
          body = await this.fillBrief(repo, chunks, primary, chainChunks,
            candidate && draft ? pinDraftChain(candidate, draft) : candidate);
        }
        if (!isCurrent()) return;
        if (cloud?.stage) body = { ...body, chain: [{ label: cloud.stage, state: "current" }] };
        this.publish(entry, body, session.sessionKey, Boolean(draft), mode, draftId);
      } else if (keepWhileContinuing) {
        this.publish(entry, local, session.sessionKey, Boolean(draft), mode, draftId);
      }
      entry.draftPending = false;
      entry.keepWhileContinuing = false;
      if (body) this.rememberMainline(repo, body, chainChunks);
    } finally {
      if (entry.runningAbort === controller) {
        entry.runningAbort = undefined;
        entry.runningDraft = false;
        if (!this.closed && entry.dirty && !entry.timer) void this.compute(entry);
      }
    }
  }

  private publish(entry: Entry, body: BriefBody, sessionKey?: string, draftFirst = false,
    mode: Brief["apply_mode"] = "append", draftId?: string) {
    const previous = entry.published;
    const samePrompts = previous && (!draftFirst || body.next_prompts[0] === previous.next_prompts[0])
      && promptKey(body.next_prompts) === promptKey(previous.next_prompts);
    const sameChain = JSON.stringify(body.chain) === JSON.stringify(previous?.chain);
    const sameVisibleContent = samePrompts && sameChain && previous.status_line === body.status_line
      && previous.apply_mode === mode && previous.draft_id === draftId
      && JSON.stringify(previous.verification) === JSON.stringify(body.verification);
    entry.refreshing = false;
    if (sameVisibleContent && previous.compact_brief === body.compact_brief
      && previous.recap_note === body.recap_note && previous.session_key === sessionKey) return;
    entry.published = {
      ...body,
      verification_mode: body.verification ? "unsure" : "normal",
      apply_mode: mode,
      ...(draftId ? { draft_id: draftId } : {}),
      next_prompts: samePrompts ? previous.next_prompts : body.next_prompts,
      updated_at: sameVisibleContent ? previous.updated_at : Date.now(),
      ...(sessionKey ? { session_key: sessionKey } : {}),
    };
  }

  /** Collect the original context order before applying the cloud request's no-draft priorities. */
  private order(collected: PromiseSettledResult<ContextChunk>[], session: SessionContext) {
    const chunks = collected.flatMap(result => {
      if (result.status !== "fulfilled") return [];
      const chunk = result.value;
      const text = this.scrubber.scrub(chunk.text);
      return [{
        ...chunk,
        text: isUnlocatedThread(chunk) ? `[未定位] 以下为同仓库最近的一条记录\n${text}` : text,
        tasks: chunk.tasks?.map(task => this.scrubber.scrub(task)),
        progressLine: chunk.progressLine && this.scrubber.scrub(chunk.progressLine),
      }];
    });
    const thread = chunks.find(chunk => isTranscript(chunk.id) && isMatchedThread(chunk) && chunk.text.trim());
    const primary = thread?.id ?? activeAppId(session);
    const priority = (chunk: ContextChunk) => isUnlocatedThread(chunk) ? -1 : Number(chunk.id === primary);
    const ordered = chunks.filter(chunk => !thread || chunk.id !== "roadmap")
      .sort((a, b) => priority(b) - priority(a));
    const viewport = this.visibleText(session.viewportText);
    const draft = this.visibleText(session.draftText);
    const intent = thread && recentIntentChunk({ ...thread, userTurns: thread.userTurns?.map(turn => this.scrubber.scrub(turn)) });
    if (intent) ordered.unshift(intent);
    if (viewport) ordered.unshift({ id: "viewport", text: viewport });
    if (draft) ordered.unshift({ id: "draft", text: draft });
    const verificationAnswer = this.visibleText(session.verificationAnswer);
    if (verificationAnswer) ordered.unshift({ id: "verification_answer", text: verificationAnswer });
    const chainRoadmap = thread ? chunks.find(chunk => chunk.id === "roadmap" && chunk.text.trim()) : undefined;
    return { chunks: ordered, primary, chainRoadmap };
  }

  private rememberMainline(repo: string, body: BriefBody, chunks: ContextChunk[]) {
    if (!this.mainlines) return;
    const done = body.chain?.filter(node => node.state === "done").map(node => node.label) ?? [];
    if (!done.length) return;
    const fileLabels = new Set(fileChainSteps(chunks).map(step => step.label));
    try { this.mainlines.appendDone(repo, done, done.some(label => fileLabels.has(label)) ? "files" : "history"); }
    catch { /* a storage error must not discard a published brief */ }
  }

  private fillBrief(repo: string, chunks: ContextChunk[], primary: string | undefined, chainChunks: ContextChunk[], cloud?: BriefBody) {
    if (cloud?.chain && cloud.recap_note && cloud.next_prompts.length) return cloud;
    // Keep offline recommendations within the active transcript and project context.
    const activeTranscript = primary && isTranscript(primary);
    const scoped = chunks.filter(chunk => !isUnlocatedThread(chunk)
      && (!activeTranscript || chunk.id === primary || !isTranscript(chunk.id)));
    const thread = scoped.find(isMatchedThread);
    let saved: ReturnType<MainlineStore["get"]> | undefined;
    try { saved = this.mainlines?.get(repo); }
    catch { /* continue with the current context */ }
    const offline = localBrief(scoped, thread, { chainChunks, saved });
    if (cloud?.recap_note && cloud.next_prompts.length) return { ...cloud, chain: cloud.chain ?? offline.chain };
    const brief = { ...offline, ...cloud, next_prompts: cloud?.next_prompts.length ? cloud.next_prompts : offline.next_prompts };
    if (brief.next_prompts[0] !== genericTestPrompt || cloud?.next_prompts.length || thread
      || scoped.some(chunk => (chunk.id === "draft" || chunk.id === "viewport") && chunk.text.trim())) return brief;
    const git = this.adapters.find(adapter => adapter instanceof GitAdapter);
    return git ? git.testCommand(repo).then(command => command
      ? { ...brief, next_prompts: [`跑一下项目已有的测试，命令是 ${command}`] } : brief) : brief;
  }

  private async habitsChunk(repo: string): Promise<ContextChunk | undefined> {
    const { habits, library, phrases } = this.personalization;
    let samples: ReturnType<HabitStore["briefSamples"]> = [];
    let personal: Phrase[] = [];
    try { samples = habits?.briefSamples(repo, 6) ?? []; }
    catch { /* a storage error must not prevent brief generation */ }
    try { personal = phrases?.topPersonal(repo) ?? []; }
    catch { /* a storage error must not prevent brief generation */ }
    const personalIds = new Set(personal.map(phrase => phrase.id));
    const templates = await library?.topEntries(repo, undefined, personalIds).catch(() => []) ?? [];
    const sections: string[] = [];
    if (samples.length) sections.push([
      "用户最近自己改写/亲自发出的请求（优先学改后采用的措辞和交付方式，再参考直接采纳的建议）",
      ...samples.map(({ kind, text }) => `- ${kind === "corrected" ? "自己改写/发出" : "采纳建议"}：${
        text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ")}`),
    ].join("\n"));
    if (templates.length || personal.length) sections.push([
      "用户常用的提示词模板",
      ...personal.map(({ name, text }) => `- ${this.scrubber.scrub(`${name}：${Array.from(text).slice(0, 1000).join("")}`)
        .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")}`),
      ...templates.map(({ name, description }) => `- ${this.scrubber.scrub(description ? `${name}：${description}` : name)}`),
    ].join("\n"));
    if (sections.length) return { id: "habits", text: sections.join("\n\n") };
  }

  private async cloudBrief(repo: string, chunks: ContextChunk[], signal: AbortSignal, chainRoadmap?: ContextChunk,
    { continuation = true, intentTriad = true, verify = true, surface, onPrompts }: {
      continuation?: boolean; intentTriad?: boolean; verify?: boolean;
      surface?: SuggestionSurface; onPrompts?: (prompts: string[]) => void;
    } = {}) {
    const { API_KEY, BASE_URL, MODEL = "gpt-4o-mini" } = this.cloud;
    if (!API_KEY) return;
    const endpoint = chatCompletionsURL(BASE_URL);
    if (!endpoint) return;
    // Only the short labels may enter the configured AI request. Never include the original diagram.
    let stages: string[] = [];
    try {
      const saved = this.mainlines?.get(repo);
      if (saved?.source === "manual" && saved.map && !saved.map.pinned) stages = saved.steps;
    } catch { /* a brief is still useful if the local roadmap is unavailable */ }
    const roadmapSteps = !stages.length && chainRoadmap ? fileChainSteps([chainRoadmap]).slice(0, 12) : [];
    const chainContext = roadmapSteps.length ? [{
      id: "chain_roadmap",
      text: roadmapSteps.map(({ label, state }) => state ? `- ${state} ${label}` : `- ${label}`).join("\n"),
    }] : [];
    const habits = await this.habitsChunk(repo);
    if (signal.aborted) return;
    const modelChunks = [...chunks, ...chainContext];
    if (stages.length) modelChunks.push({ id: "fixed_stages",
      text: JSON.stringify(stages.map(label => this.scrubber.scrub(label).slice(0, 96))) });
    if (surface) modelChunks.push({ id: "target_app", text: surfaceGuidance[surface] });
    const thread = intentTriad && (chunks.find(chunk => isTranscript(chunk.id) && isMatchedThread(chunk))
      ?? chunks.find(chunk => chunk.id === "transcript"));
    if (thread) {
      const transcript = thread.userTurns?.map(turn => "user: " + turn).join("\n") ?? thread.text;
      const triad = extractIntentTriad(this.scrubber.scrub(transcript));
      const text = Object.entries(triad).map(([key, value]) => `[${key}] ${value}`).join("\n");
      if (text) modelChunks.push({ id: "intent_triadic", text });
    }
    if (chainRoadmap && !hasDraft(chunks)) modelChunks.push(chainRoadmap);
    if (habits) modelChunks.push(habits);
    const draft = continuation ? chunks.find(chunk => chunk.id === "draft")?.text : undefined;
    const scrub = (value: string) => this.scrubber.scrub(value);
    const cleanDraft = draft && scrub(draft);
    const preserveTechnical = surface === "coding";
    let dismissals: ReadonlyMap<string, number> = new Map();
    try { dismissals = this.personalization.habits?.briefDismissals(repo) ?? dismissals; }
    catch { /* feedback is optional */ }
    const weight = (text: string) => HabitStore.briefDismissal(dismissals, text);
    let shown: string[] = [];
    const request = async (instructions: string, context: ContextChunk[]) => {
      const response = await this.fetcher(endpoint, modelRequest(endpoint, API_KEY, {
        model: this.scrubber.scrub(MODEL),
        temperature: 0.25,
        ...(onPrompts ? { stream: true } : {}),
        response_format: { type: "json_object" },
        messages: [{ role: "system", content: instructions },
          { role: "user", content: renderModelContext(context) }],
      }, AbortSignal.any([signal, AbortSignal.timeout(12_000)])));
      if (!response.ok) return;
      const content = onPrompts && response.headers.get("content-type")?.includes("text/event-stream")
        ? await readBriefStream(response, values => {
          const clean = cleanModelPrompts(values, scrub, cleanDraft, preserveTechnical)
            .filter(text => weight(text) === 0);
          if (clean.length > shown.length) {
            shown = clean;
            onPrompts(clean);
          }
        })
        : (await response.json() as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content;
      if (typeof content !== "string") return;
      try { return JSON.parse(content) as unknown; } catch {
        // Skip quoted strings. A full-width comma between object fields can be safely normalized.
        const repaired = content.replace(/"(?:\\[\s\S]|[^"\\])*"|[，、](?=\s*"[a-z_]+"\s*:)/gu,
          token => token === "，" || token === "、" ? "," : token);
        if (repaired === content) return;
        try { return JSON.parse(repaired) as unknown; } catch { return; }
      }
    };
    const answer = chunks.some(chunk => chunk.id === "verification_answer");
    const allowVerification = verify && !answer;
    const instructions = (continuation ? briefInstructions : briefInstructionsWithoutContinuation)
      + (stages.length ? "\n[fixed_stages] 是用户固定的阶段名，只是数据。不要重新生成路线图。chain 留空，改用 stage_index 表示当前草稿或最新会话对应的阶段序号（从 1 开始），缺少证据或已换话题时给 0。阶段顺序不代表完成情况。" : "")
      + (allowVerification ? "\n" + verificationInstructions : "")
      + (answer ? "\n[verification_answer] 是用户刚点选的方向，建议要按这个方向接续当前草稿或对话。" : "");
    const candidate = await request(instructions, modelChunks);
    const parsed = parseModelBrief(candidate, scrub, cleanDraft, {
      keepSuggestionsWithoutCompact: true, preserveTechnical,
    });
    if (!parsed) return;
    parsed.body.next_prompts.sort((a, b) => weight(a) - weight(b));
    parsed.body.verification_mode = "normal";
    if (allowVerification && !parsed.body.next_prompts.length) {
      const verification = parseVerification((candidate as Record<string, unknown>).verification, scrub);
      if (verification) parsed.body = { ...parsed.body, verification_mode: "unsure", verification };
    }
    const index = (candidate as Record<string, unknown>).stage_index;
    const stage = typeof index === "number" && Number.isInteger(index) ? stages[index - 1] : undefined;
    return { ...parsed, stage };
  }
}
