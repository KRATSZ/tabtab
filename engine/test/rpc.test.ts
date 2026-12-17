import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import { CardService } from "../src/precompute";
import { router, serve } from "../src/rpc";

test("Unix socket exchanges fragmented and batched newline frames, with mode 0600", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  // Relative paths keep fixtures below the macOS sockaddr_un length limit.
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new CardService(scratch);
  let server: Awaited<ReturnType<typeof serve>> | undefined;
  try {
    server = await serve(path, router(compute));
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const responses = await new Promise<any[]>((resolve, reject) => {
      const client = createConnection(path);
      const replies: any[] = [];
      let buffer = "";
      client.setTimeout(2_000, () => { client.destroy(); reject(new Error("Timeout")); });
      client.on("error", reject);
      client.on("connect", () => {
        client.write('{"jsonrpc":"2.0","id":1,"method":"heal');
        client.write('th"}\n{"jsonrpc":"2.0","id":2,"method":"unknown"}\n' +
          '{"jsonrpc":"2.0","id":3,"method":"note.read"}\n{bad json}\n' +
          '[{"jsonrpc":"2.0","method":"health"},{"jsonrpc":"2.0","id":4,"method":"health"}]\n');
      });
      client.on("data", chunk => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        replies.push(...lines.map(line => JSON.parse(line)));
        if (replies.length === 5) { client.destroy(); resolve(replies); }
      });
    });
    expect(responses[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    expect(responses[1].error.code).toBe(-32601);
    expect(responses[2].error.code).toBe(-32602);
    expect(responses[3].error.code).toBe(-32700);
    expect(responses[4]).toEqual([{ jsonrpc: "2.0", id: 4, result: { ok: true } }]);
  } finally {
    await server?.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("invalid UTF-8, non-finite IDs and oversized frames do not affect healthy clients", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new CardService(scratch);
  const server = await serve(path, router(compute));
  function exchange(wire: string | Buffer) {
    return new Promise<string>((resolve, reject) => {
      const socket = createConnection(path);
      let buffer = "";
      socket.on("connect", () => socket.write(wire));
      socket.on("data", chunk => {
        buffer += chunk.toString("utf8");
        if (buffer.includes("\n")) socket.destroy();
      });
      socket.on("error", error => {
        if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
      });
      socket.on("close", () => resolve(buffer));
      socket.setTimeout(2_000, () => socket.destroy(new Error("Fixture socket timed out")));
    });
  }
  try {
    const nonFinite = await exchange('{"jsonrpc":"2.0","id":1e999,"method":"health"}\n');
    expect(JSON.parse(nonFinite).error?.code).toBe(-32600);
    const invalid = await exchange(Buffer.concat([
      Buffer.from('{"jsonrpc":"2.0","id":"'), Buffer.from([0xff]), Buffer.from('","method":"health"}\n'),
    ]));
    expect(JSON.parse(invalid).error?.code).toBe(-32700);
    for (const ending of ["", "\n"]) {
      expect(await exchange("x".repeat(512 * 1024 + 1) + ending)).toBe("");
    }
    expect(JSON.parse(await exchange('{"jsonrpc":"2.0","id":1,"method":"health"}\n')).result.ok).toBe(true);
  } finally {
    await server.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("note.read and note.write use the injected home, return matching timestamps and validate both boundaries", async () => {
  const home = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const compute = new CardService(home);
  const dispatch = router(compute);
  const call = async (method: string, params: object) =>
    JSON.parse((await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 73, method, params })))!);
  try {
    const sessionId = "session-note";
    expect((await call("note.read", { sessionId })).result).toEqual({ sessionId, content: "", updatedAt: null });
    for (const method of ["note.read", "note.write"]) {
      for (const invalid of [null, undefined, true, "session-../../escape", "session-X\n", "thread-id", "session-"]) {
        expect((await call(method, { sessionId: invalid, content: "test" })).error.code).toBe(-32602);
      }
    }
    for (const content of [undefined, null, 7, {}, "a".repeat(65_537), "汉".repeat(21_846)]) {
      expect((await call("note.write", { sessionId, content })).error.code).toBe(-32602);
    }
    for (const content of ["完整保留\n我的笔记。", "a".repeat(65_536), ""]) {
      const written = await call("note.write", { sessionId, content });
      expect(written.result).toEqual({ sessionId, saved: true, updatedAt: expect.any(Number) });
      const result = await call("note.read", { sessionId });
      expect(result.result).toEqual({ sessionId, content, updatedAt: written.result.updatedAt });
      expect(await Bun.file(join(home, ".tabtab/notes", sessionId + ".md")).text()).toBe(content);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
