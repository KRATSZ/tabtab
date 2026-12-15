import { statSync } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import { Completion } from "./completion";
import { isSuggestionEvent, type HabitStore } from "./habits";
import type { PromptLibrary } from "./library";
import type { Precompute } from "./precompute";
import { validNotes, validMap, validMainlineSteps, type MainlineStore } from "./mainline";
import { PhraseMissing, validPhraseId, validPhraseName, validPhraseText, type PhraseStore } from "./phrases";

const maxRequest = 512 * 1024;
const maxPendingResponse = 4 * 1024 * 1024;
const maxInFlight = 32;
const maxBatch = 64;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function repoPath(path: unknown) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.length > 4096) return;
  return normalize(path).replace(/\/+$/, "") || "/";
}

function existingDirectory(path: unknown) {
  if (typeof path !== "string") return;
  const repo = repoPath(path);
  if (!repo) return;
  try { if (statSync(path).isDirectory()) return repo; }
  catch { /* missing or inaccessible */ }
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}]/u.test(value);

type Optional = { ok: true; value?: string } | { ok: false };

function optional(value: unknown, max: number, multiline = false): Optional {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string" || value.length > max) return { ok: false };
  const control = multiline ? /[^\P{Cc}\n\t]/u.test(value) : /[\p{Cc}]/u.test(value);
  return control ? { ok: false } : { ok: true, value };
}

const sessionFields = { sessionKey: 512, sessionTitle: 512, appBundle: 256, draftText: 4000, viewportText: 4000,
  verificationAnswer: 180 } as const;

function sessionParams(params: Record<string, unknown>) {
  const repo = repoPath(params.repoPath);
  if (!repo || (params.force !== undefined && typeof params.force !== "boolean")
    || (params.supportsVerification !== undefined && typeof params.supportsVerification !== "boolean")
    || (params.hasDraft !== undefined && typeof params.hasDraft !== "boolean")) return;
  const ctx: Partial<Record<keyof typeof sessionFields, string | undefined>> = {};
  for (const field of Object.keys(sessionFields) as (keyof typeof sessionFields)[]) {
    const value = optional(params[field], sessionFields[field], field === "draftText" || field === "viewportText");
    if (!value.ok) return;
    ctx[field] = value.value;
  }
  return { repo, ctx: {
    ...ctx,
    force: params.force === true,
    supportsVerification: params.supportsVerification === true,
    ...(params.hasDraft === undefined ? {} : { hasDraft: params.hasDraft }),
  } };
}

const rpcError = (code: number, message: string, id: unknown = null) =>
  ({ jsonrpc: "2.0", id, error: { code, message } });

const parseError = JSON.stringify(rpcError(-32700, "Parse error"));
function replyTo(id: unknown) {
  return {
    notification: id === undefined,
    fail: (code: number, message: string) => id === undefined ? undefined : rpcError(code, message, id),
    success: (result: unknown) => id === undefined ? undefined : { jsonrpc: "2.0", id, result },
  };
}
type Reply = ReturnType<typeof replyTo>;
const encodeReply = (value: unknown) => value === undefined ? undefined : JSON.stringify(value);

export function router(precompute: Precompute, completion = new Completion(),
                       { habits, library, mainlines, phrases, configurationIssue, cloudEnabled }: {
                         habits?: HabitStore; library?: PromptLibrary; configurationIssue?: string; cloudEnabled?: boolean;
                         mainlines?: MainlineStore; phrases?: PhraseStore;
                       } = {}) {
  const cloudState = { cloud_enabled: cloudEnabled, configuration_issue: configurationIssue };
  const active = new WeakMap<AbortSignal, AbortController>();
  const standalone = new AbortController().signal;

  function recordFeedback(params: Record<string, unknown>, { fail, success }: Reply) {
    const repo = repoPath(params.repoPath);
    const { source, id, event, text, eventId, prompt } = params;
    if (!repo || !habits) return fail(repo ? -32603 : -32602, repo ? "Habits unavailable" : "Invalid feedback");
    try {
      if (source === undefined && id === undefined && event === undefined &&
          typeof prompt === "string" && prompt.trim() && prompt.length <= 65_536) {
        // P1 clients could submit an adopted example without a library identity.
        habits.record({ repoPath: repo, source: "legacy", id: "example", event: "adopted", text: prompt });
      } else {
        if (!identifier(source) || !identifier(id) ||
            (event !== "adopted" && event !== "edited" && event !== "ignored") ||
            (text !== undefined && (typeof text !== "string" || text.length > 65_536)) ||
            (eventId !== undefined && !identifier(eventId))) return fail(-32602, "Invalid feedback");
        habits.record({ repoPath: repo, source, id, event, text: text as string | undefined, eventId: eventId as string | undefined });
      }
      return success({ recorded: true });
    } catch {
      return fail(-32603, "Feedback write failed");
    }
  }

  function recordSuggestion(params: Record<string, unknown>, { fail, success }: Reply) {
    const repo = repoPath(params.repoPath);
    const { event, text, eventId, adoptionId, editedTimes } = params;
    if (!repo || !isSuggestionEvent(event) || typeof text !== "string" || text.length > 65_536 ||
        (eventId !== undefined && !identifier(eventId)) ||
        (adoptionId !== undefined && (event !== "corrected" || !identifier(adoptionId))) ||
        (editedTimes !== undefined && (event !== "corrected" || typeof editedTimes !== "number"
          || !Number.isInteger(editedTimes) || editedTimes < 1 || editedTimes > 10_000))) return fail(-32602, "Invalid suggestion feedback");
    if (!habits) return fail(-32603, "Habits unavailable");
    try {
      habits.recordSuggestion({ repoPath: repo, event, text, eventId,
        adoptionId: adoptionId as string | undefined, editedTimes: editedTimes as number | undefined });
      return success({ recorded: true });
    } catch {
      return fail(-32603, "Feedback write failed");
    }
  }

  function phraseRequest(method: string, params: Record<string, unknown>, { fail, success }: Reply) {
    const { id, name, text, candidateId } = params;
    const repo = repoPath(params.repoPath);
    const invalid = () => fail(-32602, "Invalid phrase parameters");
    try {
      switch (method) {
        case "phrases.list":
          if (Object.keys(params).length) return invalid();
          if (phrases) return success({ entries: phrases.list() });
          break;
        case "phrases.save":
          if ((id !== undefined && !validPhraseId(id)) || !validPhraseName(name) || !validPhraseText(text)) return invalid();
          if (phrases) return success({ entry: phrases.save({ id: id as string | undefined, name, text }) });
          break;
        case "phrases.delete":
          if (!validPhraseId(id)) return invalid();
          if (phrases) {
            phrases.delete(id);
            return success({ ok: true });
          }
          break;
        case "phrases.suggestions":
          if (!repo) return invalid();
          if (phrases) return success({ candidates: phrases.suggestions(repo) });
          break;
        case "phrases.accept":
        case "phrases.dismiss":
          if (!repo || typeof candidateId !== "string" || !/^[0-9a-f]{64}$/u.test(candidateId) ||
              (method === "phrases.accept" && name !== undefined && !validPhraseName(name))) return invalid();
          if (phrases) {
            if (method === "phrases.accept")
              return success({ entry: phrases.accept(repo, candidateId, name as string | undefined) });
            phrases.dismiss(repo, candidateId);
            return success({ ok: true });
          }
          break;
      }
      return fail(-32603, "Phrase storage unavailable");
    } catch (error) {
      if (error instanceof PhraseMissing) return fail(-32602, "Phrase or candidate is no longer available");
      return fail(-32603, "Phrase storage failed");
    }
  }

  function suggest(params: Record<string, unknown>, client: AbortSignal, reply: Reply) {
    const repo = repoPath(params.repoPath);
    const sessionKey = optional(params.sessionKey, 512);
    const { prefix } = params;
    if (!repo || !sessionKey.ok || typeof prefix !== "string" || prefix.length > 8192
      || /[\p{Cc}\u2028\u2029]/u.test(prefix)) return reply.fail(-32602, "Expected an absolute repoPath and a single-line prefix");
    active.get(client)?.abort();
    if (reply.notification) return;
    if (!prefix.trim()) return reply.success({ suffix: "" });
    let examples: string[];
    try { examples = habits?.recentExamples(repo) ?? []; }
    catch { return reply.fail(-32603, "Habit history unavailable"); }
    const pending = new AbortController();
    active.set(client, pending);
    const signal = AbortSignal.any([client, pending.signal]);
    return completion.suggest(precompute.cachedCompactBrief(repo, sessionKey.value), prefix, examples, signal)
      .then(suffix => reply.success({ suffix: signal.aborted ? "" : suffix }))
      .finally(() => { if (active.get(client) === pending) active.delete(client); });
  }

  function dispatch(request: unknown, client: AbortSignal) {
    if (!record(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || ("id" in request && request.id !== null && typeof request.id !== "string" && !Number.isFinite(request.id))) {
      return rpcError(-32600, "Invalid Request");
    }
    const { id, method } = request;
    const reply = replyTo(id);
    const { fail, success } = reply;
    if (request.params !== undefined && !record(request.params)) return fail(-32602, "Invalid params");
    const params = request.params ?? {};
    switch (method) {
      case "habits.clear":
        if (!habits) return fail(-32603, "Habits unavailable");
        try { habits.clear(); }
        catch { return fail(-32603, "Could not clear habits"); }
        return success({ ok: true });
      case "health":
        return success({ ok: true, ...cloudState });
      case "context.get":
      case "context.watch":
      case "context.refresh": {
        const parsed = sessionParams(params);
        if (!parsed) return fail(-32602, "Expected an absolute repoPath and valid session params");
        const { repo, ctx } = parsed;
        if (method === "context.refresh") return success(precompute.refresh(repo, ctx));
        if (method === "context.get") return success(precompute.get(repo, ctx));
        return success({ ...precompute.watch(repo, ctx), ...cloudState });
      }
      case "context.unwatch": {
        const repo = repoPath(params.repoPath);
        const sessionKey = optional(params.sessionKey, 512);
        if (!repo || !sessionKey.ok) return fail(-32602, "Expected an absolute repoPath and a valid sessionKey");
        return success(precompute.unwatch(repo, sessionKey.value));
      }
      case "card.read": {
        const repo = existingDirectory(params.repoPath);
        const { threadId, appBundle } = params;
        if (!repo || !identifier(threadId) || !identifier(appBundle)) return fail(-32602, "Invalid card request");
        if (appBundle !== "com.openai.codex" && appBundle !== "com.deepseek.dsh") return success({ card: null });
        return precompute.readCard(repo, appBundle, threadId, client).then(success);
      }
      case "advisor.read": {
        const parsed = sessionParams(params);
        const text = optional(params.text, 4000, true);
        const history = optional(params.history, 8000, true);
        const model = optional(params.model, 160);
        const portfolio = params.portfolio === undefined ? true : typeof params.portfolio === "boolean";
        if (!parsed || !existingDirectory(parsed.repo) || !text.ok || !history.ok || !model.ok)
          return fail(-32602, "Invalid project question");
        if (!portfolio) return fail(-32602, "Invalid portfolio flag");
        if (!mainlines) return fail(-32603, "Mainline storage unavailable");
        try {
          const { sessionKey, sessionTitle, appBundle, draftText, hasDraft } = parsed.ctx;
          // Advisor requests only carry the boolean draft state. A legacy
          // draftText can still opt into the safe state, but its contents must
          // never enter the advisor session or its evidence.
          const advisorSession = { sessionKey, sessionTitle, appBundle,
            hasDraft: hasDraft === true || Boolean(draftText?.trim()) };
          return precompute.advise(parsed.repo, advisorSession, mainlines.project(parsed.repo),
            { text: text.value, history: history.value, model: model.value?.trim(), portfolio: params.portfolio === true }, client)
            .then(success, () => fail(-32603, "Project unavailable"));
        } catch { return fail(-32603, "Project unavailable"); }
      }
      case "advisor.confirm": {
        const repo = existingDirectory(params.repoPath);
        if (!repo || !validNotes(params.notes) || !validMainlineSteps(params.steps)
          || typeof params.revision !== "string" || (params.pinned !== undefined && typeof params.pinned !== "string"))
          return fail(-32602, "Invalid project notes");
        if (!mainlines) return fail(-32603, "Mainline storage unavailable");
        try { return success(mainlines.confirm(repo, params.revision, params.notes, params.steps, params.pinned)); }
        catch { return fail(-32603, "Project save failed"); }
      }
      case "mainline.get":
      case "mainline.set": {
        const repo = existingDirectory(params.repoPath);
        const steps = method === "mainline.set" ? params.steps : [];
        if (!repo || !validMainlineSteps(steps) || !validMap(params.map, steps)) {
          return fail(-32602, "Expected an existing absolute directory and valid mainline steps");
        }
        if (!mainlines) return fail(-32603, "Mainline storage unavailable");
        try {
          return success(method === "mainline.get" ? mainlines.get(repo) : mainlines.set(repo, steps, params.map));
        } catch {
          return fail(-32603, "Mainline storage failed");
        }
      }
      case "library.search": {
        const repo = repoPath(params.repoPath);
        const { query, trigger } = params;
        if (!repo || typeof query !== "string" || query.length > 4096 || /[\p{Cc}]/u.test(query) ||
            (trigger !== "/" && trigger !== "$")) return fail(-32602, "Invalid library query");
        if (!library) return fail(-32603, "Library unavailable");
        return library.search(query, trigger, repo)
          .then(entries => success({ entries }), () => fail(-32603, "Library search failed"));
      }
      case "feedback.record":
        return recordFeedback(params, reply);
      case "feedback.suggestion":
        return recordSuggestion(params, reply);
      case "phrases.list":
      case "phrases.save":
      case "phrases.delete":
      case "phrases.suggestions":
      case "phrases.accept":
      case "phrases.dismiss":
        return phraseRequest(method, params, reply);
      case "complete.suggest":
        return suggest(params, client, reply);
      default:
        return fail(-32601, "Method not found");
    }
  }

  return (line: string, client = standalone) => {
    let request: unknown;
    try { request = JSON.parse(line); } catch { return parseError; }
    if (Array.isArray(request)) {
      if (!request.length || request.length > maxBatch) return JSON.stringify(rpcError(-32600, "Invalid Request"));
      const replies = request.map(item => dispatch(item, client));
      const encode = (values: unknown[]) => {
        const responses = values.filter(reply => reply !== undefined);
        return responses.length ? JSON.stringify(responses) : undefined;
      };
      return replies.some(reply => reply instanceof Promise) ? Promise.all(replies).then(encode) : encode(replies);
    }
    const reply = dispatch(request, client);
    return reply instanceof Promise ? reply.then(encodeReply) : encodeReply(reply);
  };
}

async function removeStaleSocket(path: string) {
  const existing = await lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!existing) return;
  if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("Unsafe socket path");
  const refused = await new Promise<boolean>(resolve => {
    const probe = createConnection(path);
    const inUse = () => { probe.destroy(); resolve(false); };
    probe.setTimeout(500, inUse);
    probe.once("connect", inUse);
    probe.once("error", error => resolve((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
  });
  if (!refused) throw new Error("Engine socket is already in use");
  const current = await lstat(path);
  if (current.ino !== existing.ino || current.dev !== existing.dev) throw new Error("Engine socket changed during startup");
  await unlink(path);
}

function frameReader(processLine: (frame: Buffer) => void, socket: ReturnType<typeof createConnection>) {
  let buffer = Buffer.alloc(0);
  let used = 0;
  return (chunk: Buffer) => {
    for (let offset = 0; offset < chunk.length && !socket.destroyed;) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      const size = used + end - offset;
      if (size > maxRequest) { socket.destroy(); return; }
      if (used === 0 && newline >= 0) {
        processLine(chunk.subarray(offset, end));
      } else {
        if (size > buffer.length) {
          const expanded = Buffer.allocUnsafe(Math.min(maxRequest, Math.max(4096, size, 2 * buffer.length)));
          buffer.copy(expanded, 0, 0, used);
          buffer = expanded;
        }
        chunk.copy(buffer, used, offset, end);
        used = size;
        if (newline < 0) return;
        processLine(buffer.subarray(0, used));
        used = 0;
      }
      offset = end + 1;
    }
  };
}

export async function serve(path: string,
                            dispatch: (line: string, client: AbortSignal) => string | undefined | Promise<string | undefined>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await removeStaleSocket(path);
  const clients = new Set<ReturnType<typeof createConnection>>();
  const server = createServer(socket => {
    clients.add(socket);
    const client = new AbortController();
    socket.on("end", () => client.abort());
    socket.on("close", () => {
      client.abort();
      clients.delete(socket);
    });
    socket.on("error", () => socket.destroy());
    let pending = 0;
    const send = (value: string | undefined) => {
      if (value !== undefined && !socket.destroyed && socket.writable) socket.write(value + "\n");
      if (socket.writableLength > maxPendingResponse) socket.destroy();
    };
    const processLine = (frame: Buffer) => {
      let line: string;
      try { line = utf8.decode(frame); }
      catch { send(parseError); return; }
      if (pending >= maxInFlight) { socket.destroy(); return; }
      try {
        const reply = dispatch(line, client.signal);
        if (reply instanceof Promise) {
          pending++;
          void reply.then(send).catch(() => socket.destroy()).finally(() => pending--);
        } else send(reply);
      } catch {
        socket.destroy();
      }
    };
    socket.on("data", frameReader(processLine, socket));
  });
  const oldMask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  } finally {
    process.umask(oldMask);
  }
  try {
    await chmod(path, 0o600);
  } catch (error) {
    server.close();
    for (const socket of clients) socket.destroy();
    throw error;
  }
  return {
    async close() {
      for (const socket of clients) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
