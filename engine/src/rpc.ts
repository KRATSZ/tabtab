import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import { Completion } from "./completion";
import type { HabitStore } from "./habits";
import type { PromptLibrary } from "./library";
import type { Precompute } from "./precompute";

const maxRequest = 512 * 1024;
const maxPendingResponse = 4 * 1024 * 1024;
const maxInFlight = 32;
const maxBatch = 64;
const parseError = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
const utf8 = new TextDecoder("utf-8", { fatal: true });
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function repoPath(path: unknown) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.length > 4096) return;
  return normalize(path).replace(/\/+$/, "") || "/";
}

const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\p{Cc}]/u.test(value);

export function router(precompute: Precompute, completion = new Completion(),
                       { habits, library, configurationIssue, cloudEnabled }: {
                         habits?: HabitStore; library?: PromptLibrary; configurationIssue?: string; cloudEnabled?: boolean;
                       } = {}) {
  const cloudState = { cloud_enabled: cloudEnabled, configuration_issue: configurationIssue };
  const active = new WeakMap<AbortSignal, AbortController>();
  const standalone = new AbortController().signal;
  const error = (code: number, message: string, id: unknown = null) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });

  function dispatch(request: unknown, client: AbortSignal) {
    if (!record(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || ("id" in request && request.id !== null && typeof request.id !== "string" && !Number.isFinite(request.id))) {
      return error(-32600, "Invalid Request");
    }
    const { id, method, params } = request;
    const fail = (code: number, message: string) => id === undefined ? undefined : error(code, message, id);
    const success = (result: unknown) => id === undefined ? undefined : { jsonrpc: "2.0", id, result };
    if (params !== undefined && !record(params)) return fail(-32602, "Invalid params");
    let result: unknown;
    switch (method) {
      case "habits.clear":
        if (!habits) return fail(-32603, "Habits unavailable");
        try { habits.clear(); }
        catch { return fail(-32603, "Could not clear habits"); }
        result = { ok: true };
        break;
      case "health":
        result = { ok: true, ...cloudState };
        break;
      case "context.get":
      case "context.watch": {
        const repo = repoPath(params?.repoPath);
        if (!repo) return fail(-32602, "Expected an absolute repoPath");
        result = method === "context.get" ? precompute.get(repo) : { ...precompute.watch(repo), ...cloudState };
        break;
      }
      case "library.search": {
        const repo = repoPath(params?.repoPath);
        const { query, trigger } = params ?? {};
        if (!repo || typeof query !== "string" || query.length > 4096 || /[\p{Cc}]/u.test(query) ||
            (trigger !== "/" && trigger !== "$")) return fail(-32602, "Invalid library query");
        if (!library) return fail(-32603, "Library unavailable");
        return library.search(query, trigger, repo)
          .then(entries => success({ entries }), () => fail(-32603, "Library search failed"));
      }
      case "feedback.record": {
        const repo = repoPath(params?.repoPath);
        const { source, id: promptId, event, text, eventId, prompt } = params ?? {};
        if (!repo || !habits) return fail(repo ? -32603 : -32602, repo ? "Habits unavailable" : "Invalid feedback");
        try {
          if (source === undefined && promptId === undefined && event === undefined &&
              typeof prompt === "string" && prompt.trim() && prompt.length <= 65_536) {
            // P1 clients could submit an adopted example without a library identity.
            habits.record({ repoPath: repo, source: "legacy", id: "example", event: "adopted", text: prompt });
          } else {
            if (!identifier(source) || !identifier(promptId) ||
                (event !== "adopted" && event !== "edited" && event !== "ignored") ||
                (text !== undefined && (typeof text !== "string" || text.length > 65_536)) ||
                (eventId !== undefined && !identifier(eventId))) return fail(-32602, "Invalid feedback");
            habits.record({ repoPath: repo, source, id: promptId, event, text: text as string | undefined, eventId: eventId as string | undefined });
          }
        } catch {
          return fail(-32603, "Feedback write failed");
        }
        result = { recorded: true };
        break;
      }
      case "complete.suggest": {
        const repo = repoPath(params?.repoPath);
        const prefix = params?.prefix;
        if (!repo || typeof prefix !== "string" || prefix.length > 8192 || /[\p{Cc}\u2028\u2029]/u.test(prefix))
          return fail(-32602, "Expected an absolute repoPath and a single-line prefix");
        active.get(client)?.abort();
        if (id === undefined) return;
        if (!prefix.trim()) return success({ suffix: "" });
        let examples: string[];
        try { examples = habits?.recentExamples(repo) ?? []; }
        catch { return fail(-32603, "Habit history unavailable"); }
        const pending = new AbortController();
        active.set(client, pending);
        const signal = AbortSignal.any([client, pending.signal]);
        return completion.suggest(precompute.cachedCompactBrief(repo), prefix, examples, signal)
          .then(suffix => success({ suffix: signal.aborted ? "" : suffix }))
          .finally(() => { if (active.get(client) === pending) active.delete(client); });
      }
      default:
        return fail(-32601, "Method not found");
    }
    return success(result);
  }

  return (line: string, client = standalone) => {
    let request: unknown;
    try { request = JSON.parse(line); } catch { return parseError; }
    if (Array.isArray(request)) {
      if (!request.length || request.length > maxBatch) return JSON.stringify(error(-32600, "Invalid Request"));
      const replies = request.map(item => dispatch(item, client));
      const encode = (values: unknown[]) => {
        const responses = values.filter(reply => reply !== undefined);
        return responses.length ? JSON.stringify(responses) : undefined;
      };
      return replies.some(reply => reply instanceof Promise) ? Promise.all(replies).then(encode) : encode(replies);
    }
    const reply = dispatch(request, client);
    const encode = (value: unknown) => value === undefined ? undefined : JSON.stringify(value);
    return reply instanceof Promise ? reply.then(encode) : encode(reply);
  };
}

export async function serve(path: string,
                            dispatch: (line: string, client: AbortSignal) => string | undefined | Promise<string | undefined>) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const existing = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existing) {
    if (!existing.isSocket() || existing.uid !== process.getuid?.()) throw new Error("Unsafe socket path");
    const refused = await new Promise<boolean>(resolve => {
      const probe = createConnection(path);
      probe.setTimeout(500, () => { probe.destroy(); resolve(false); });
      probe.once("connect", () => { probe.destroy(); resolve(false); });
      probe.once("error", error => resolve((error as NodeJS.ErrnoException).code === "ECONNREFUSED"));
    });
    if (!refused) throw new Error("Engine socket is already in use");
    const current = await lstat(path);
    if (current.ino !== existing.ino || current.dev !== existing.dev) throw new Error("Engine socket changed during startup");
    await unlink(path);
  }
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
    let buffer = Buffer.alloc(0);
    let used = 0;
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
    socket.on("data", chunk => {
      let offset = 0;
      while (offset < chunk.length) {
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
        if (socket.destroyed) return;
        offset = end + 1;
      }
    });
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
