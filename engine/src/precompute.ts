import { CodexAdapter, GitAdapter, activeAppId, isTranscript, watchStamp, type ContextAdapter, type ContextChunk, type SessionContext } from "./adapters";
import { SecretScrubber } from "./scrubber";
import { chatCompletionsURL, modelRequest, type CloudConfig } from "./config";
import { briefInstructions, genericTestPrompt, localBrief, parseModelBrief, pinDraftChain, type BriefBody } from "./brief";
import { fileChainSteps } from "./chain";
import { hasDraftContent, honorsDraft, mergeDraftPriority } from "./draft-priority";
import type { MainlineStore } from "./mainline";

export interface Brief extends BriefBody {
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

/** Session-scoped cache key: without a sessionKey the plain repo path is the default entry. */
export function cacheKey(repo: string, sessionKey?: string) {
  return sessionKey ? repo + "\u0000" + sessionKey : repo;
}

function promptKey(prompts: string[]) {
  return JSON.stringify([...prompts].sort());
}

type Pending = { state: "pending"; session_key?: string };

type Entry = {
  repo: string;
  published?: Brief;
  refreshing?: boolean;
  stamp?: string;
  timer?: ReturnType<typeof setTimeout>;
  waitingForViewport?: boolean;
  draftPending?: boolean;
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

const pending = ({ session: { sessionKey } }: Entry): Pending =>
  sessionKey ? { state: "pending", session_key: sessionKey } : { state: "pending" };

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
  ) {
    this.scrubber = new SecretScrubber(cloud.API_KEY);
    if (pollMs > 0) this.poller = setInterval(() => void this.poll(), pollMs);
  }

  get(repo: string, ctx: ComputeContext = {}): { state: "ready"; brief: Brief } | Pending {
    const entry = this.entry(repo, ctx);
    this.apply(entry, ctx, ctx.force === true ? "force" : "none");
    if (ctx.force === true) return pending(entry);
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
    return JSON.stringify([await this.fingerprint(repo, ctx), this.visibleDraft(ctx.draftText),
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
    const draft = this.visibleDraft(ctx.draftText);
    const draftChanged = draft !== this.visibleDraft(entry.session.draftText);
    entry.session = {
      sessionKey: ctx.sessionKey, sessionTitle: ctx.sessionTitle,
      appBundle: ctx.appBundle, viewportText: ctx.viewportText,
      ...(ctx.draftText !== undefined ? { draftText: ctx.draftText } : {}),
    };
    const signature = JSON.stringify([ctx.sessionKey ?? "", ctx.sessionTitle ?? "", ctx.appBundle ?? "",
      draft, this.viewportSignature(ctx)]);
    const changed = signature !== entry.signature;
    const switched = entry.signature !== "" && !sameSession;
    entry.signature = signature;
    if (switched) {
      entry.stamp = undefined;
      entry.draftPending = false;
      if (draftChanged) entry.runningAbort?.abort();
    }
    if (draftChanged && !switched) {
      entry.draftPending = true;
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

  private visibleDraft(value?: string) {
    const text = this.visibleText(value);
    return hasDraftContent(text) ? text : "";
  }

  private async compute(entry: Entry) {
    if (this.closed) return;
    entry.dirty = false;
    entry.startedAt = Date.now();
    entry.runningSignature = entry.signature;
    const { generation, session, repo, draftPending } = entry;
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
      const collected = await Promise.allSettled(this.adapters.map(adapter =>
        Promise.resolve().then(() => adapter.collect(repo, session))));
      if (!isCurrent()) return;
      const { chunks, primary, chainRoadmap } = this.order(collected, session);
      const chainChunks = chainRoadmap ? [...chunks, chainRoadmap] : chunks;
      const draft = chunks.find(chunk => chunk.id === "draft")?.text;
      let local: BriefBody | undefined;
      if (draftPending) {
        local = await this.fillBrief(repo, chunks, primary, chainChunks);
        if (!isCurrent()) return;
        entry.draftPending = false;
        this.publish(entry, local, session.sessionKey, Boolean(draft));
      }

      const cloud = await this.cloudBrief(chunks, controller.signal, chainRoadmap).catch(() => undefined);
      if (!isCurrent()) return;
      let body = local;
      if (cloud || !local) {
        const candidate = cloud?.body;
        let draftFirst = false;
        if (draft && (!cloud?.body.next_prompts.length || !honorsDraft({
          next_prompts: cloud.body.next_prompts,
          chain: cloud.hasExplicitCurrent ? cloud.body.chain : undefined,
        }, draft))) {
          local ??= await this.fillBrief(repo, chunks, primary, chainChunks);
          body = mergeDraftPriority(local, candidate, draft);
          draftFirst = true;
        } else {
          body = await this.fillBrief(repo, chunks, primary, chainChunks,
            candidate && draft ? pinDraftChain(candidate, draft) : candidate);
        }
        if (!isCurrent()) return;
        this.publish(entry, body, session.sessionKey, draftFirst);
      }
      this.rememberMainline(repo, body, chainChunks);
    } finally {
      if (entry.runningAbort === controller) {
        entry.runningAbort = undefined;
        entry.runningDraft = false;
        if (!this.closed && entry.dirty && !entry.timer) void this.compute(entry);
      }
    }
  }

  private publish(entry: Entry, body: BriefBody, sessionKey?: string, draftFirst = false) {
    const previous = entry.published;
    const samePrompts = previous && (!draftFirst || body.next_prompts[0] === previous.next_prompts[0])
      && promptKey(body.next_prompts) === promptKey(previous.next_prompts);
    const sameChain = JSON.stringify(body.chain) === JSON.stringify(previous?.chain);
    const sameVisibleContent = samePrompts && sameChain && previous.status_line === body.status_line;
    entry.refreshing = false;
    if (sameVisibleContent && previous.compact_brief === body.compact_brief
      && previous.recap_note === body.recap_note && previous.session_key === sessionKey) return;
    entry.published = {
      ...body,
      next_prompts: samePrompts ? previous.next_prompts : body.next_prompts,
      updated_at: sameVisibleContent ? previous.updated_at : Date.now(),
      ...(sessionKey ? { session_key: sessionKey } : {}),
    };
  }

  /** The draft and viewport precede the active conversation, project context and fallback records. */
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
    const thread = chunks.find(chunk => isMatchedThread(chunk) && chunk.text.trim());
    const primary = thread?.id ?? activeAppId(session);
    const priority = (chunk: ContextChunk) => isUnlocatedThread(chunk) ? -1 : Number(chunk.id === primary);
    const ordered = chunks.filter(chunk => !thread || chunk.id !== "roadmap")
      .sort((a, b) => priority(b) - priority(a));
    const viewport = this.visibleText(session.viewportText);
    const draft = this.visibleDraft(session.draftText);
    if (viewport) ordered.unshift({ id: "viewport", text: viewport });
    if (draft) ordered.unshift({ id: "draft", text: draft });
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
      ? { ...brief, next_prompts: [`跑一下项目已有的测试（${command}）`] } : brief) : brief;
  }

  private async cloudBrief(chunks: ContextChunk[], signal: AbortSignal, chainRoadmap?: ContextChunk) {
    const { API_KEY, BASE_URL, MODEL = "gpt-4o-mini" } = this.cloud;
    if (!API_KEY) return;
    const endpoint = chatCompletionsURL(BASE_URL);
    if (!endpoint) return;
    const roadmapSteps = chainRoadmap ? fileChainSteps([chainRoadmap]).slice(0, 12) : [];
    const chainContext = roadmapSteps.length ? [{
      id: "chain_roadmap",
      text: roadmapSteps.map(({ label, state }) => state ? `- ${state} ${label}` : `- ${label}`).join("\n"),
    }] : [];
    const response = await this.fetcher(endpoint, modelRequest(endpoint, API_KEY, {
      model: this.scrubber.scrub(MODEL),
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: briefInstructions },
        { role: "user", content: [...chunks, ...chainContext].filter(chunk => chunk.id !== "roadmap" || chunk.text.trim())
          .map(renderChunk).join("\n\n") },
      ],
    }, AbortSignal.any([signal, AbortSignal.timeout(12_000)])));
    if (!response.ok) return;
    const data = await response.json() as { choices?: { message?: { content?: string } }[] };
    let candidate: unknown;
    try { candidate = JSON.parse(data.choices?.[0]?.message?.content ?? "null"); } catch { return; }
    return parseModelBrief(candidate, value => this.scrubber.scrub(value));
  }
}
