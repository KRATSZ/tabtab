import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MainlineStore } from "../src/mainline";
import { Precompute } from "../src/precompute";
import { router } from "../src/rpc";

async function fixture(run: (path: string, repo: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pt-mainline-"));
  const repo = join(dir, "repo");
  try {
    await mkdir(repo);
    await run(join(dir, "support", "mainlines.json"), repo);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("automatic mainlines accumulate unique steps in order and drop the oldest at twelve", async () => {
  await fixture(async (path, repo) => {
    let now = 100;
    const store = new MainlineStore(path, () => now);
    expect(store.get(repo)).toEqual({ repoPath: repo, steps: [], source: "history" });
    store.appendDone(repo, [" 接通 CSV 导出 ", "接通csv导出", " ", "长".repeat(25)], "files");
    expect(store.get(repo)).toEqual({ repoPath: repo, steps: ["接通 CSV 导出"], source: "files" });
    now++;
    store.appendDone(repo, ["接通 Csv 导出"], "history");
    expect(JSON.parse(await readFile(path, "utf8"))[repo].updatedAt).toBe(100);

    const steps = Array.from({ length: 13 }, (_, index) => `已完成步骤 ${index}`);
    store.appendDone(repo, steps, "history");
    expect(new MainlineStore(path).get(repo)).toEqual({ repoPath: repo, steps: steps.slice(1), source: "files" });
    expect(JSON.parse(await readFile(path, "utf8"))[repo].updatedAt).toBe(101);
  });
});

test("manual mainlines are deduplicated and only set can replace them, including an empty plan", async () => {
  await fixture(async (path, repo) => {
    const store = new MainlineStore(path, () => 123);
    const previous = new MainlineStore(path, () => 124);
    previous.appendDone(repo, ["自动记录"], "history");
    expect(store.set(repo, [" Review CSV ", "reviewcsv", "接着做"])).toEqual({ ok: true, steps: ["Review CSV", "接着做"] });
    previous.appendDone(repo, ["新的自动记录"], "files");
    expect(JSON.parse(await readFile(path, "utf8"))[repo]).toEqual({
      steps: ["Review CSV", "接着做"], source: "manual", updatedAt: 123,
    });
    expect(previous.set(repo, [])).toEqual({ ok: true, steps: [] });
    store.appendDone(repo, ["自动填入"], "history");
    expect(store.get(repo)).toEqual({ repoPath: repo, steps: [], source: "manual" });
  });
});

test("corrupt files read as empty and writes atomically replace the old inode with a 0600 file", async () => {
  await fixture(async (path, repo) => {
    const store = new MainlineStore(path);
    store.set(repo, ["旧步骤"]);
    await writeFile(path, "{破损的 JSON");
    await chmod(path, 0o644);
    expect(store.get(repo)).toEqual({ repoPath: repo, steps: [], source: "history" });

    const old = await open(path, "r");
    try {
      store.appendDone(repo, ["恢复的步骤"], "history");
      const latest = await stat(path);
      expect(latest.ino).not.toBe((await old.stat()).ino);
      expect(latest.mode & 0o777).toBe(0o600);
      expect(await old.readFile("utf8")).toBe("{破损的 JSON");
      expect(store.get(repo).steps).toEqual(["恢复的步骤"]);
      expect((await readdir(join(path, ".."))).filter(filename => filename.endsWith(".tmp"))).toEqual([]);
    } finally { await old.close(); }
  });
});

test.skipIf(process.platform !== "darwin")("macOS engine processes serialize updates to the same JSON file", async () => {
  await fixture(async (path, repo) => {
    const modulePath = new URL("../src/mainline.ts", import.meta.url).href;
    const children = ["甲", "乙"].map(prefix => Bun.spawn([process.execPath, "--no-env-file", "-e", `
      import { MainlineStore } from ${JSON.stringify(modulePath)};
      const [path, repo, prefix] = process.argv.slice(1);
      const store = new MainlineStore(path);
      for (let index = 0; index < 6; index++) store.appendDone(repo, [prefix + index], "history");
    `, path, repo, prefix], { stdout: "ignore", stderr: "pipe" }));
    await Promise.all(children.map(async child => {
      if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text());
    }));
    expect(new MainlineStore(path).get(repo).steps.sort())
      .toEqual(["甲0", "甲1", "甲2", "甲3", "甲4", "甲5", "乙0", "乙1", "乙2", "乙3", "乙4", "乙5"].sort());
  });
});

test("mainline RPC gets and sets without a cloud key or any project file I/O", async () => {
  await fixture(async (path, repo) => {
    const compute = new Precompute([{
      id: "unused", watchPaths: () => { throw new Error("Unexpected watch"); },
      collect: async () => { throw new Error("Unexpected collection"); },
    }], {}, 5, 0);
    const dispatch = router(compute, undefined, { mainlines: new MainlineStore(path), cloudEnabled: false });
    function rpc(method: string, params: unknown) {
      return JSON.parse(dispatch(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })) as string);
    }
    try {
      const marker = join(repo, "sentinel.txt");
      await writeFile(marker, "本项目保持原样");
      expect(rpc("mainline.get", { repoPath: repo + "/." }).result).toEqual({ repoPath: repo, steps: [], source: "history" });
      expect(rpc("mainline.set", { repoPath: repo, steps: [" 看清现状 ", "看清 现状", "𠀀".repeat(24)] }).result)
        .toEqual({ ok: true, steps: ["看清现状", "𠀀".repeat(24)] });
      expect(rpc("mainline.get", { repoPath: repo }).result).toEqual({
        repoPath: repo, steps: ["看清现状", "𠀀".repeat(24)], source: "manual",
      });
      for (const repoPath of [undefined, 4, "", ".", "repo", marker, `${marker}/..`, join(marker, "child"), join(repo, "missing"), repo + "\0"]) {
        expect(rpc("mainline.get", { repoPath }).error.code).toBe(-32602);
        expect(rpc("mainline.set", { repoPath, steps: [] }).error.code).toBe(-32602);
      }
      for (const steps of [undefined, "无效", [12], ["　 "], ["𠀀".repeat(25)], Array(13).fill("超项")]) {
        expect(rpc("mainline.set", { repoPath: repo, steps }).error.code).toBe(-32602);
      }
      const steps = ["规划", "虚拟实验室 ↔ 真实实验室", "验证"];
      const map = { original: "  项目\n   ├──虚拟实验室   ↔   真实实验室\n", pinned: steps[1] };
      expect(rpc("mainline.set", { repoPath: repo, steps, map }).result.ok).toBe(true);
      const reopened = new MainlineStore(path);
      reopened.appendDone(repo, ["旧阶段"], "history");
      expect(reopened.get(repo)).toEqual({ repoPath: repo, steps, source: "manual", map });
      expect(reopened.get(repo + "/other").map).toBeUndefined();
      for (const bad of [{ original: 5 }, { original: "x".repeat(16385) }, { ...map, pinned: "旧阶段" }]) {
        expect(rpc("mainline.set", { repoPath: repo, steps, map: bad }).error.code).toBe(-32602);
        expect(reopened.get(repo).map).toEqual(map);
      }
      expect(rpc("mainline.set", { repoPath: repo, steps, map: { original: map.original } }).result.ok).toBe(true);
      expect(reopened.get(repo).map).toEqual({ original: map.original });
      expect(await readdir(repo)).toEqual(["sentinel.txt"]);
      expect(await readFile(marker, "utf8")).toBe("本项目保持原样");
    } finally { compute.close(); }
  });
});
