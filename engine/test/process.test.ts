import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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
  const children: ReturnType<typeof launch>[] = [];
  function launch(monitored = false, cloudOverrides: Record<string, string | undefined> = {}) {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/index.ts"),
      ...(monitored ? ["--parent-stdin"] : [])], {
      env: { ...process.env, HOME: home, BASE_URL: mock.baseURL, API_KEY: "fixture-known-key",
        MODEL: "fixture-brief-model", COMPLETION_MODEL: "fixture-continuation-model", ...cloudOverrides },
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

test("real engine falls back if SQLite is corrupt or exclusively locked after startup", async () => {
  await withEngine(async ({ support, launch, rpc }) => {
    const path = join(support, "habits.sqlite");
    await writeFile(path, "invalid SQLite fixture", { mode: 0o600 });
    const first = launch();
    await ready(rpc);
    expect(await Bun.file(path).text()).toBe("invalid SQLite fixture");
    first.kill();
    await first.exited;
    await rm(path);
    launch();
    await ready(rpc);
    const lock = new Database(path);
    try {
      lock.exec("BEGIN EXCLUSIVE");
      const params = { repoPath: "/fixture" };
      const started = performance.now();
      const entries = (await rpc("library.search", { ...params, trigger: "/", query: "" })).result.entries;
      expect(entries).toHaveLength(8);
      expect(entries.every((entry: { id: string }) => /^preset-\d+\.md$/.test(entry.id))).toBe(true);
      expect((await rpc("complete.suggest", { ...params, prefix: "Continue" })).result).toEqual({ suffix: " then verify ✅" });
      expect((await rpc("feedback.record", { ...params, source: "template", id: "example", event: "adopted" })).result)
        .toEqual({ recorded: true });
      expect(performance.now() - started).toBeLessThan(600);
    } finally { lock.close(); }
  });
}, 10_000);

test("managed and standalone engines share phrases and the input search sees saves and deletes", async () => {
  await withEngine(async ({ launch, rpc, support }) => {
    launch();
    launch(false, { PROMPT_TAB_APP_SOCKET: "1" });
    const app = join(support, "app.sock");
    await Promise.all([ready(rpc), ready((method, params) => rpc(method, params, app))]);

    const params = { name: "Shared name", text: "Follow the newly saved phrase." };
    const [first, second] = await Promise.all([rpc("phrases.save", params), rpc("phrases.save", params, app)]);
    const ids = [first.result.entry.id, second.result.entry.id].sort();
    expect(ids).toEqual(["shared-name-2.md", "shared-name.md"]);
    const search = async () => (await rpc("library.search", { repoPath: "/fixture", trigger: "/", query: "Shared name" })).result.entries;
    await eventually(async () => (await search()).length === 2 ? true : undefined);
    for (const id of ids) expect((await rpc("phrases.delete", { id }, app)).result.ok).toBe(true);
    await eventually(async () => (await search()).length === 0 ? true : undefined);
    expect((await rpc("phrases.list")).result.entries).toHaveLength(9);
  });
}, 10_000);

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

test("real HTTP mock drives brief and continuation success, fallbacks and streaming timeout", async () => {
  await withEngine(async ({ home, launch, rpc, mock }) => {
    launch();
    await ready(rpc);
    for (const mode of ["normal", "fixture-http-error", "fixture-invalid-json"]) {
      const repoPath = join(home, mode);
      await mkdir(repoPath);
      await writeFile(join(repoPath, "progress.md"), mode + "\nPASSWORD=fixture-context-secret\nfixture-known-key\n");
      const get = () => rpc("context.get", { repoPath });
      expect((await get()).result.state).toBe("pending");
      const brief = await eventually(async () => (await get()).result.brief);
      expect(brief.status_line.includes("Mock brief ready")).toBe(mode === "normal");
      const result = await rpc("complete.suggest", { repoPath, prefix: mode + " apiKey='tiny-input-fixture'" });
      expect(result.result.suffix).toBe(mode === "normal" ? " then verify ✅" : "");
    }
    const started = performance.now();
    const timedOut = await rpc("complete.suggest", { repoPath: home, prefix: "fixture-slow" });
    expect(timedOut.result.suffix).toBe("");
    expect(performance.now() - started).toBeWithin(1_350, 2_200);
    expect(mock.requests.map(request => request.model)).toEqual([
      "fixture-brief-model", "fixture-continuation-model", "fixture-brief-model", "fixture-continuation-model",
      "fixture-brief-model", "fixture-continuation-model", "fixture-continuation-model",
    ]);
    const payloads = JSON.stringify(mock.requests);
    for (const privateText of ["fixture-context-secret", "fixture-known-key", "tiny-input-fixture"]) {
      expect(payloads).not.toContain(privateText);
    }
  });
}, 10_000);

test("invalid API configuration is reported over health while local briefs remain available", async () => {
  await withEngine(async ({ home, launch, rpc, mock }) => {
    launch(false, { BASE_URL: "https://api.invalid/v1?typo=yes" });
    await ready(rpc);
    const health = (await rpc("health")).result;
    expect(health).toMatchObject({ ok: true, cloud_enabled: false, configuration_issue: "base_url" });
    const params = { repoPath: home };
    expect(await eventually(async () => (await rpc("context.get", params)).result.brief)).toBeDefined();
    expect((await rpc("complete.suggest", { ...params, prefix: "Continue" })).result).toEqual({ suffix: "" });
    expect(mock.requests).toHaveLength(0);
  });
});

test("real HTTP mock covers 300 ms and 1.2 s and recovers after rate limiting", async () => {
  await withEngine(async ({ home, launch, rpc, mock }) => {
    launch();
    await ready(rpc);
    const cases = [
      { mode: "fixture-300ms", delay: 300 },
      { mode: "fixture-1200ms", delay: 1200 },
      { mode: "fixture-rate-limit", delay: 0 },
      { mode: "recovered-normal", delay: 0 },
    ];
    for (const { mode, delay } of cases) {
      const repoPath = join(home, mode);
      await mkdir(repoPath);
      await writeFile(join(repoPath, "progress.md"), mode + "\n");
      const started = performance.now();
      expect((await rpc("context.get", { repoPath })).result.state).toBe("pending");
      const brief = await eventually(async () => (await rpc("context.get", { repoPath })).result.brief);
      const briefMs = performance.now() - started;
      const cloud = mode !== "fixture-rate-limit";
      expect(brief.status_line).toContain(cloud ? "Mock brief ready" : mode);
      expect(briefMs).toBeGreaterThanOrEqual(delay);
      expect(briefMs).toBeLessThan(delay + 1000);

      const completionStarted = performance.now();
      const completion = await rpc("complete.suggest", { repoPath, prefix: mode });
      const completionMs = performance.now() - completionStarted;
      expect(completion.result.suffix).toBe(cloud ? " then verify ✅" : "");
      expect(completionMs).toBeGreaterThanOrEqual(delay);
      expect(completionMs).toBeLessThan(delay + 1000);
      console.log(`[provider] ${mode} brief=${briefMs.toFixed(1)} ms suffix=${completionMs.toFixed(1)} ms`);
      if (mode === "fixture-rate-limit") {
        const recovered = await rpc("complete.suggest", { repoPath, prefix: "retry normally" });
        expect(recovered.result.suffix).toBe(" then verify ✅");
      }
    }
    expect(mock.requests).toHaveLength(9);
  });
}, 10_000);


test("app-owned engine restarts with saved settings while standalone engine stays running", async () => {
  await withEngine(async ({ home, support, launch, rpc, mock }) => {
    const appSocket = join(support, "app.sock");
    const appRPC = (method: string, params?: object) => rpc(method, params, appSocket);
    const config = join(support, "config.json");
    const repoPath = join(home, "fixture");
    await mkdir(repoPath);
    await writeFile(config, JSON.stringify({ BASE_URL: mock.baseURL, MODEL: "first", COMPLETION_MODEL: "second" }));
    launch();
    await ready(rpc);
    const firstApp = launch(true, { PROMPT_TAB_APP_SOCKET: "1", API_KEY: "", MODEL: undefined, COMPLETION_MODEL: undefined });
    await ready(appRPC);
    expect((await appRPC("health")).result.cloud_enabled).toBe(false);
    expect((await appRPC("feedback.record", { repoPath, source: "template", id: "test", event: "adopted" })).result.recorded).toBe(true);
    expect((await appRPC("habits.clear")).result).toEqual({ ok: true });
    const db = new Database(join(support, "habits.sqlite"), { readonly: true });
    try { expect(db.query("SELECT COUNT(*) AS count FROM habit_events").get()).toEqual({ count: 0 }); }
    finally { db.close(); }
    firstApp.stdin.end();
    expect(await firstApp.exited).toBe(0);
    expect((await rpc("health")).result.ok).toBe(true);

    await writeFile(config, JSON.stringify({ BASE_URL: mock.baseURL, MODEL: "updated", COMPLETION_MODEL: "updated-stream" }));
    const secondApp = launch(true, { PROMPT_TAB_APP_SOCKET: "1", API_KEY: "fixture-keychain-env", MODEL: undefined, COMPLETION_MODEL: undefined });
    await ready(appRPC);
    expect((await appRPC("health")).result.cloud_enabled).toBe(true);
    expect((await appRPC("complete.suggest", { repoPath, prefix: "fixture" })).result.suffix).toBe(" then verify ✅");
    expect(mock.requests.at(-1)?.model).toBe("updated-stream");
    secondApp.stdin.end();
    expect(await secondApp.exited).toBe(0);
    expect((await rpc("health")).result.ok).toBe(true);
  });
}, 8_000);
