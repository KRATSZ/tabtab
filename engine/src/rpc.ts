import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import type { Precompute } from "./precompute";

const maxLine = 64 * 1024;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function router(precompute: Precompute) {
  // P2: replace this bounded, process-local feedback queue with opt-in ranking.
  const feedback: Record<string, unknown>[] = [];
  const error = (code: number, message: string, id: unknown = null) =>
    ({ jsonrpc: "2.0", id, error: { code, message } });

  function dispatch(request: unknown) {
    if (!record(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string"
      || ("id" in request && request.id !== null && typeof request.id !== "string" && typeof request.id !== "number")) {
      return error(-32600, "Invalid Request");
    }
    const { id, method, params } = request;
    const fail = (code: number, message: string) => id === undefined ? undefined : error(code, message, id);
    if (params !== undefined && !record(params)) return fail(-32602, "Invalid params");
    let result: unknown;
    switch (method) {
      case "health":
        result = { ok: true };
        break;
      case "context.get":
      case "context.watch": {
        const path = (params as Record<string, unknown> | undefined)?.repoPath;
        if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0") || path.length > 4096)
          return fail(-32602, "Expected an absolute repoPath");
        const repo = normalize(path).replace(/\/+$/, "") || "/";
        result = method === "context.get" ? precompute.get(repo) : precompute.watch(repo);
        break;
      }
      case "feedback.record":
        if (!record(params)) return fail(-32602, "Expected feedback object");
        if (feedback.length >= 256) feedback.shift();
        feedback.push(params);
        result = { recorded: true };
        break;
      case "complete.suggest":
        // P1: reserved for inline completion.
        return fail(-32601, "Completion is reserved for P1");
      default:
        return fail(-32601, "Method not found");
    }
    return id === undefined ? undefined : { jsonrpc: "2.0", id, result };
  }

  return (line: string): string | undefined => {
    let request: unknown;
    try { request = JSON.parse(line); } catch { return JSON.stringify(error(-32700, "Parse error")); }
    if (Array.isArray(request)) {
      if (!request.length) return JSON.stringify(error(-32600, "Invalid Request"));
      const responses = request.map(dispatch).filter(reply => reply !== undefined);
      return responses.length ? JSON.stringify(responses) : undefined;
    }
    const reply = dispatch(request);
    return reply === undefined ? undefined : JSON.stringify(reply);
  };
}

export async function serve(path: string, dispatch: (line: string) => string | undefined) {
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
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => socket.destroy());
    let buffered = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      let newline: number;
      while ((newline = buffered.indexOf(10)) >= 0) {
        if (newline > maxLine) { socket.destroy(); return; }
        const reply = dispatch(buffered.subarray(0, newline).toString("utf8"));
        buffered = buffered.subarray(newline + 1);
        if (reply !== undefined) socket.write(reply + "\n");
        if (socket.writableLength > 4 * maxLine) { socket.destroy(); return; }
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
