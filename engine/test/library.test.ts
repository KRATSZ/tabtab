import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import { HabitStore } from "../src/habits";
import { PromptLibrary } from "../src/library";
import { Precompute } from "../src/precompute";
import { router, serve } from "../src/rpc";

const fixtures = join(import.meta.dir, "fixtures");
const fixtureHome = join(fixtures, "home");
const fixtureRepo = join(fixtures, "repo");

test("library loads fixture sources, parses frontmatter and skips bad entries without logging their bodies", async () => {
  const warnings: string[] = [];
  const habits = new HabitStore(":memory:");
  const library = new PromptLibrary(fixtureHome, habits, warning => warnings.push(warning));
  try {
    expect(await library.search("dr", "$", fixtureRepo)).toEqual([{
      source: "skill", id: "deep-review", name: "deep-review", description: "Review code for regressions.", text: "$deep-review",
    }]);
    expect(await library.search("tri", "$", fixtureRepo)).toEqual([{
      source: "template", id: "triage.json", name: "Triage", description: "Look at the failing jobs", text: "Triage the failed jobs.",
    }]);
    const commands = await library.search("", "/", fixtureRepo);
    expect(commands.map(item => [item.name, item.text])).toEqual([
      ["inspect", "/inspect"], ["plain", "/plain"],
      ["Release checklist", "Summarize the changes.\nList the checks to run."], ["sanity", "/sanity"],
    ]);
    expect(commands[0]).toMatchObject({ source: "project-command", description: "Project-local inspection" });
    expect(await library.search("inspect", "/", join(fixtures, "no-project-commands"))).toEqual([{
      source: "command", id: "inspect", name: "inspect", description: "Inspect the current changes", text: "/inspect",
    }]);
    expect(warnings).toHaveLength(3);
    expect(warnings.sort()).toEqual([
      "Prompt Tab skipped an invalid command entry", "Prompt Tab skipped an invalid skill entry",
      "Prompt Tab skipped an invalid template entry",
    ]);
    expect(await library.topEntries(fixtureRepo)).toEqual([]);
    habits.record({ source: "skill", id: "deep-review", event: "adopted", repoPath: "/remote" });
    habits.record({ source: "template", id: "triage.json", event: "adopted", repoPath: fixtureRepo });
    habits.record({ source: "command", id: "plain", event: "ignored", repoPath: fixtureRepo });
    expect(await library.topEntries(fixtureRepo)).toEqual([
      { name: "Triage", description: "Look at the failing jobs" },
      { name: "deep-review", description: "Review code for regressions." },
    ]);
    expect(await library.topEntries(fixtureRepo, 1)).toEqual([{ name: "Triage", description: "Look at the failing jobs" }]);
  } finally {
    library.close();
    habits.close();
  }
});

test("library incrementally watches new directories, file changes, deletion and rename and reads at most 64 KiB", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "prompt-tab-library-"));
  const home = join(scratch, "home");
  const repo = join(scratch, "repo");
  await cp(fixtureHome, home, { recursive: true });
  const warnings: string[] = [];
  const habits = new HabitStore(":memory:");
  const library = new PromptLibrary(home, habits, warning => warnings.push(warning), 20);
  async function waitFor(condition: () => Promise<boolean>) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await Bun.sleep(20);
    }
    expect(await condition()).toBe(true);
  }

  try {
    expect(await library.search("watch", "/", repo)).toEqual([]);
    const dir = join(repo, ".claude/commands");
    await mkdir(dir, { recursive: true });
    const command = join(dir, "watched.md");
    await writeFile(command, "---\ndescription: Before\n---\nBody");
    await waitFor(async () => (await library.search("watch", "/", repo))[0]?.description === "Before");
    await writeFile(command, "---\ndescription: After\n---\nBody");
    await waitFor(async () => (await library.search("watch", "/", repo))[0]?.description === "After");
    await rename(command, join(dir, "renamed.md"));
    await waitFor(async () => (await library.search("rename", "/", repo))[0]?.name === "renamed");
    expect(await library.search("watch", "/", repo)).toEqual([]);
    await rm(join(dir, "renamed.md"));
    await waitFor(async () => (await library.search("rename", "/", repo)).length === 0);

    const path = join(home, "Library/Application Support/PromptTab/templates/large.md");
    await writeFile(path, "x".repeat(64 * 1024) + "outside the read limit");
    await waitFor(async () => (await library.search("large", "/", repo)).length === 1);
    expect((await library.search("large", "/", repo))[0].text).toBe("x".repeat(64 * 1024));
    expect(warnings).toHaveLength(3);
  } finally {
    library.close();
    habits.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("library.search and feedback.record round-trip on the Unix socket and rank up to eight matches", async () => {
  const scratch = await mkdtemp(join(import.meta.dir, ".rpc-"));
  const path = relative(process.cwd(), join(scratch, "e.sock"));
  const repo = join(scratch, "repo");
  const dir = join(repo, ".claude/commands");
  await mkdir(dir, { recursive: true });
  await Promise.all(Array.from({ length: 10 }, (_, i) => writeFile(join(dir, `check-${i}.md`), "Command")));
  const habits = new HabitStore(join(scratch, "habits.sqlite"));
  const library = new PromptLibrary(fixtureHome, habits, () => {});
  const compute = new Precompute([], {}, 30, 0);
  const server = await serve(path, router(compute, undefined, { habits, library }));
  let nextId = 0;
  const rpc = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const client = createConnection(path);
    const id = ++nextId;
    let buffer = "";
    client.setEncoding("utf8");
    client.setTimeout(1000, () => client.destroy(new Error("RPC timed out")));
    client.on("error", reject);
    client.on("connect", () => client.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"));
    client.on("data", (chunk: string) => {
      buffer += chunk;
      if (!buffer.endsWith("\n")) return;
      client.destroy();
      const reply = JSON.parse(buffer);
      expect(reply).toMatchObject({ jsonrpc: "2.0", id });
      resolve(reply);
    });
  });
  try {
    const search = (query: string, trigger = "/") => rpc("library.search", { query, trigger, repoPath: repo });
    const first = (await search("ck")).result.entries;
    expect(first.map((item: { name: string }) => item.name)).toEqual(
      Array.from({ length: 8 }, (_, i) => `check-${i}`),
    );
    const { source, id } = first[4];
    expect((await rpc("feedback.record", { repoPath: repo, source, id, event: "adopted", text: "/check-4" })).result)
      .toEqual({ recorded: true });
    expect((await search("check")).result.entries[0]).toMatchObject({ name: "check-4", text: "/check-4" });
    expect((await search("check", "$")).result.entries).toEqual([]);
    expect((await search("check", "!")).error.code).toBe(-32602);
    expect((await rpc("feedback.record", { repoPath: repo, source, id, event: "edited" })).result).toEqual({ recorded: true });
  } finally {
    await server.close();
    compute.close();
    library.close();
    habits.close();
    await rm(scratch, { recursive: true, force: true });
  }
});
