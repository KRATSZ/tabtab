import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import { Completion } from "./completion";
import type { Precompute } from "./precompute";

const maxLine = 64 * 1024;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function repoPath(path: unknown) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.length > 4096) return;
  return normalize(path).replace(/\/+$/, "") || "/";
}

export function router(precompute: Precompute, completion = new Completion()) {
  // P2: replace this bounded, process-local feedback queue with opt-in ranking.
  const feedback: Record<string, unknown>[] = [];
  const active = new WeakMap<AbortSignal, AbortController>();
  const standalone = new AbortController().signal;
  const error = (code: number, message: string, id: unknown = null) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });

  function dispatch(request: unknown, client: AbortSignal) {
    if (!record(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || ("id" in request && request.id !== null && typeof request.id !== "string" && typeof request.id !== "number")) {
      return error(-32600, "Invalid Request");
    }
    const { id, method, params } = request;
    const fail = (code: number, message: string) => id === undefined ? undefined : error(code, message, id);
    const success = (result: unknown) => id === undefined ? undefined : { jsonrpc: "2.0", id, result };
    if (params !== undefined && !record(params)) return fail(-32602, "Invalid params");
    let result: unknown;
    switch (method) {
      case "health":
        result = { ok: true };
        break;
      case "context.get":
      case "context.watch": {
        const repo = repoPath(params?.repoPath);
        if (!repo) return fail(-32602, "Expected an absolute repoPath");
        result = method === "context.get" ? precompute.get(repo) : precompute.watch(repo);
        break;
      }
      case "feedback.record":
        if (!record(params)) return fail(-32602, "Expected feedback object");
        if (feedback.length >= 256) feedback.shift();
        feedback.push(params);
        result = { recorded: true };
        break;
      case "complete.suggest": {
        const repo = repoPath(params?.repoPath);
        const prefix = params?.prefix;
        if (!repo || typeof prefix !== "string" || prefix.length > 8192 || /[\p{Cc}\u2028\u2029]/u.test(prefix))
          return fail(-32602, "Expected an absolute repoPath and a single-line prefix");
        active.get(client)?.abort();
        if (id === undefined) return;
        if (!prefix.trim()) return success({ suffix: "" });
        const pending = new AbortController();
        active.set(client, pending);
        const examples = feedback.slice().reverse()
          .filter(item => repoPath(item.repoPath) === repo && typeof item.prompt === "string" && item.prompt.trim())
          .slice(0, 3).map(item => item.prompt as string);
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
    try { request = JSON.parse(line); } catch { return JSON.stringify(error(-32700, "Parse error")); }
    if (Array.isArray(request)) {
      if (!request.length) return JSON.stringify(error(-32600, "Invalid Request"));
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
    let buffered = Buffer.alloc(0);
    const send = (value: string | undefined) => {
      if (value !== undefined && !socket.destroyed && socket.writable) socket.write(value + "\n");
      if (socket.writableLength > 4 * maxLine) socket.destroy();
    };
    socket.on("data", chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      let newline: number;
      while ((newline = buffered.indexOf(10)) >= 0) {
        if (newline > maxLine) { socket.destroy(); return; }
        const reply = dispatch(buffered.subarray(0, newline).toString("utf8"), client.signal);
        buffered = buffered.subarray(newline + 1);
        if (reply instanceof Promise) void reply.then(send).catch(() => socket.destroy());
        else send(reply);
        if (socket.destroyed) return;
      }
      if (buffered.length > maxLine) socket.destroy();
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
