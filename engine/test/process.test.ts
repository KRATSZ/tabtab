import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMock } from "./mock-server";
import { createConnection } from "node:net";

async function eventually<T>(action: () => Promise<T | undefined>): Promise<T> {
  const deadline = performance.now() + 4_000;
  do {
    const result = await action();
    if (result !== undefined) return result;
    await Bun.sleep(15);
  } while (performance.now() < deadline);
  throw new Error("Fixture did not become ready");
}

async function withEngine(run: (fixture: {
  home: string; support: string; socket: string;
  launch: typeof launch;
  rpc: (method: string, params?: object, endpoint?: string) => Promise<any>;
  mock: ReturnType<typeof startMock>;
}) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "pt-"));
  const support = join(home, "Library/Application Support/PromptTab");
  const socket = join(support, "engine.sock");
  const mock = startMock();
  const children: Bun.Subprocess<"pipe", "pipe", "pipe">[] = [];
  function launch(monitored = false, cloudOverrides: Record<string, string | undefined> = {}) {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/index.ts"),
      ...(monitored ? ["--parent-stdin"] : [])], {
      env: { ...process.env, HOME: home, PROMPT_TAB_HOME: home, BASE_URL: mock.baseURL, API_KEY: "fixture-known-key",
        MODEL: "fixture-card-model", ...cloudOverrides },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    children.push(child);
    return child;
  }
  function rpc(method: string, params?: object, endpoint = socket) {
    return new Promise<any>((resolve, reject) => {
      const client = createConnection(endpoint);
      let buffer = "";
      client.setTimeout(3_000, () => { client.destroy(); reject(new Error("RPC timed out")); });
      client.once("error", reject);
      client.once("end", () => reject(new Error("RPC ended early")));
      client.once("connect", () => client.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n"));
      client.on("data", chunk => {
        buffer += chunk.toString();
        if (buffer.endsWith("\n")) {
          client.destroy();
          try { resolve(JSON.parse(buffer)); } catch (error) { reject(error); }
        }
      });
    });
  }
  try {
    await mkdir(support, { recursive: true });
    await run({ home, support, socket, launch, rpc, mock });
  } finally {
    for (const child of children) child.kill(9);
    await Promise.all(children.map(child => child.exited));
    mock.server.stop(true);
    await rm(home, { recursive: true, force: true });
  }
}

const ready = (rpc: (method: string, params?: object) => Promise<any>) =>
  eventually(async () => (await rpc("health").catch(() => undefined))?.result?.ok || undefined);

test("owned engine exits when the parent pipe closes and removes its socket", async () => {
  await withEngine(async ({ launch, rpc, socket }) => {
    const child = launch(true);
    await ready(rpc);
    child.stdin.end();
    const exited = await eventually(async () => child.exitCode ?? undefined);
    expect(exited).toBe(0);
    expect(await stat(socket).catch(() => undefined)).toBeUndefined();
  });
}, 8_000);

test("invalid API configuration is reported over health and notes still work offline", async () => {
  await withEngine(async ({ launch, rpc, mock }) => {
    launch(false, { BASE_URL: "https://api.invalid/v1?typo=yes" });
    await ready(rpc);
    expect((await rpc("health")).result).toMatchObject({ ok: true, cloud_enabled: false, configuration_issue: "base_url" });
    const note = { sessionId: "session-offline", content: "断网也能记" };
    expect((await rpc("note.write", note)).result.saved).toBe(true);
    expect((await rpc("note.read", { sessionId: note.sessionId })).result).toMatchObject(note);
    expect(mock.requests).toHaveLength(0);
  });
});

test("app-owned engine restarts with saved settings while standalone engine stays running", async () => {
  await withEngine(async ({ home, support, launch, rpc, mock }) => {
    const appSocket = join(support, "app.sock");
    const appRPC = (method: string, params?: object) => rpc(method, params, appSocket);
    const config = join(support, "config.json");
    const repoPath = join(home, "fixture");
    await mkdir(repoPath);
    await writeFile(config, JSON.stringify({ BASE_URL: mock.baseURL, MODEL: "first" }));
    launch();
    await ready(rpc);
    const firstApp = launch(true, { PROMPT_TAB_APP_SOCKET: "1", API_KEY: "", MODEL: undefined });
    await ready(appRPC);
    expect((await appRPC("health")).result.cloud_enabled).toBe(false);
    const threadId = "session-fixture";
    const log = join(home, ".dsh/sessions/data", threadId);
    await mkdir(log, { recursive: true });
    await writeFile(join(log, "session.v4.jsonl.zstd"), Bun.zstdCompressSync([
      { type: "session", version: 4, id: threadId, cwd: repoPath },
      { type: "user/message", data: { role: "user", content: [{ type: "text", text: "整理课程安排" }] } },
    ].map(row => JSON.stringify(row)).join("\n")));
    const params = { repoPath, threadId, appBundle: "com.deepseek.dsh" };
    expect((await appRPC("card.read", params)).result.status).toBe("unavailable");
    firstApp.stdin.end();
    expect(await firstApp.exited).toBe(0);
    expect((await rpc("health")).result.ok).toBe(true);

    await writeFile(config, JSON.stringify({ BASE_URL: mock.baseURL, MODEL: "updated" }));
    const secondApp = launch(true, { PROMPT_TAB_APP_SOCKET: "1", API_KEY: "fixture-keychain-env", MODEL: undefined });
    await ready(appRPC);
    expect((await appRPC("health")).result.cloud_enabled).toBe(true);
    expect((await appRPC("card.read", params)).result.status).toBe("ready");
    expect(mock.requests.at(-1)?.model).toBe("updated");
    secondApp.stdin.end();
    expect(await secondApp.exited).toBe(0);
    expect((await rpc("health")).result.ok).toBe(true);
  });
}, 8_000);
