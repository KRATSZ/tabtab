import { statSync } from "node:fs";
import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { createServer, createConnection } from "node:net";
import { dirname, isAbsolute, normalize } from "node:path";
import type { CardService } from "./precompute";
import { readSessionNote, validNoteContent, validNoteSessionId, writeSessionNote } from "./session-notes";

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

const rpcError = (code: number, message: string, id: unknown = null) =>
  ({ jsonrpc: "2.0", id, error: { code, message } });

const parseError = JSON.stringify(rpcError(-32700, "Parse error"));
function replyTo(id: unknown) {
  return {
    fail: (code: number, message: string) => id === undefined ? undefined : rpcError(code, message, id),
    success: (result: unknown) => id === undefined ? undefined : { jsonrpc: "2.0", id, result },
  };
}
const encodeReply = (value: unknown) => value === undefined ? undefined : JSON.stringify(value);

export function router(cards: CardService, { configurationIssue, cloudEnabled }: {
  configurationIssue?: string; cloudEnabled?: boolean;
} = {}) {
  const home = cards.home;
  const cloudState = { cloud_enabled: cloudEnabled, configuration_issue: configurationIssue };
  const standalone = new AbortController().signal;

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
      case "health":
        return success({ ok: true, ...cloudState });
      case "card.read": {
        const repo = existingDirectory(params.repoPath);
        const { appBundle, force } = params;
        const threadId = optional(params.threadId, 256);
        const sessionKey = optional(params.sessionKey, 512);
        const sessionTitle = optional(params.sessionTitle, 512);
        const viewport = typeof params.viewportText === "string" ? params.viewportText.replaceAll("\r", "\n") : params.viewportText;
        const viewportText = optional(viewport, 4000, true);
        if (!repo || !identifier(appBundle) || !threadId.ok || !sessionKey.ok || !sessionTitle.ok || !viewportText.ok
          || (threadId.value !== undefined && !identifier(threadId.value))
          || (appBundle !== "com.deepseek.dsh" && appBundle !== "com.openai.codex")
          || (force !== undefined && typeof force !== "boolean")) return fail(-32602, "Invalid card request");
        return cards.readCard(repo, appBundle, {
          threadId: threadId.value, sessionKey: sessionKey.value, sessionTitle: sessionTitle.value,
          viewportText: viewportText.value, force: force === true,
        }, client).then(success, () => fail(-32603, "Card read failed"));
      }
      case "note.read":
      case "note.write": {
        const { sessionId, content } = params;
        if (!validNoteSessionId(sessionId)) return fail(-32602, "Invalid note session ID");
        if (method === "note.read") {
          return readSessionNote(sessionId, home).then(note => success({ sessionId, ...note }),
            () => fail(-32603, "Note read failed"));
        }
        if (!validNoteContent(content)) return fail(-32602, "Invalid note content");
        return writeSessionNote(sessionId, content, home).then(saved => success({ sessionId, ...saved }),
          () => fail(-32603, "Note write failed"));
      }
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
