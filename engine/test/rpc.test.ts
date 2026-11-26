import { expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import { Precompute } from "../src/precompute";
import { router, serve } from "../src/rpc";

test("Unix socket exchanges fragmented and batched newline frames, with mode 0600", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  // Relative paths keep fixtures below the macOS sockaddr_un length limit.
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new Precompute([], {}, 10, 0);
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
        client.write('th"}\n{"jsonrpc":"2.0","id":2,"method":"context.get","params":{"repoPath":"/repo"}}\n' +
          '{"jsonrpc":"2.0","id":3,"method":"complete.suggest"}\n{bad json}\n' +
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
    expect(responses[1].result).toEqual({ state: "pending" });
    expect(responses[2].error.code).toBe(-32602);
    expect(responses[3].error.code).toBe(-32700);
    expect(responses[4]).toEqual([{ jsonrpc: "2.0", id: 4, result: { ok: true } }]);
  } finally {
    await server?.close();
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("invalid UTF-8, non-finite IDs and oversized frames do not affect healthy clients", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const compute = new Precompute([], {}, 10, 0);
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
    compute.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
