import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HabitStore } from "../src/habits";

const day = 86_400_000;
const repoPath = "/repository";

test("habit migrations are idempotent and secure new and existing databases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  let store = new HabitStore(path, () => 1234);
  try {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    store.record({ source: "template", id: "daily", repoPath, event: "adopted", text: "Check tests", eventId: "event-1" });
    store.close();
    await chmod(path, 0o644);
    store = new HabitStore(path, () => 5678);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    store.record({ source: "template", id: "daily", repoPath, event: "adopted", text: "Duplicate", eventId: "event-1" });
    expect(store.recentExamples(repoPath)).toEqual([]);

    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
      expect(db.query("SELECT source, prompt_id, repo_hash, event, occurred_at FROM habit_events").all()).toEqual([{
        source: "template", prompt_id: "daily", event: "adopted", occurred_at: 1234,
        repo_hash: createHash("sha256").update(repoPath).digest("hex"),
      }]);
    } finally { db.close(); }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("habit weighting ranks recent local adoptions above older and remote ones and penalizes ignores", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  let now = 60 * day;
  const store = new HabitStore(join(dir, "habits.sqlite"), () => now);
  const prompts = ["old", "remote", "local", "ignored", "neutral", "mixed"].map(id => ({ source: "command", id }));
  try {
    // The old local event has a quarter of its original weight.
    now = 0;
    store.record({ ...prompts[0], repoPath, event: "adopted" });
    now = 60 * day;
    store.record({ ...prompts[1], repoPath: "/other", event: "adopted" });
    store.record({ ...prompts[2], repoPath, event: "adopted" });
    store.record({ ...prompts[3], repoPath, event: "ignored" });
    store.record({ ...prompts[4], repoPath, event: "edited", text: "An edit adds no vote" });
    store.record({ ...prompts[5], repoPath, event: "adopted" });
    store.record({ ...prompts[5], repoPath: "/other", event: "ignored" });

    const scores = store.scores(prompts, repoPath);
    const score = (prompt: typeof prompts[number]) => HabitStore.scoreFor(scores, prompt);
    expect(prompts.map(score)).toEqual([1 / 3, 1 / 2, 2 / 3, -2 / 3, 0, 1 / 4]);
    expect([...prompts].sort((a, b) => score(b) - score(a)).map(prompt => prompt.id))
      .toEqual(["local", "remote", "old", "mixed", "neutral", "ignored"]);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("feedback text stays out of SQLite and only adoptions become in-memory examples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  const store = new HabitStore(path);
  const entry = { source: "template", id: "example", repoPath };
  const editStart = "x ".repeat(505);
  try {
    store.record({ ...entry, event: "edited", text: editStart + "TOKEN=never-store-this" });
    store.record({ ...entry, event: "edited", text: "a ".repeat(700) });
    store.record({ ...entry, event: "ignored", text: "discard this" });
    store.record({ ...entry, event: "adopted", text: "Bearer adoption-secret" });
    expect(store.recentExamples(repoPath)).toEqual(["[REDACTED]"]);
    expect(store.recentExamples("/other")).toEqual([]);

    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("SELECT event, example_text FROM habit_events ORDER BY sequence").all()).toEqual([
        { event: "edited", example_text: null },
        { event: "edited", example_text: null },
        { event: "ignored", example_text: null },
        { event: "adopted", example_text: null },
      ]);
    } finally { db.close(); }
    const contents = await Bun.file(path).text();
    expect(contents).not.toContain("never-store-this");
    expect(contents).not.toContain("adoption-secret");
    expect(contents).not.toContain(repoPath);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("version-one database migration clears existing draft bytes and preserves ranking", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  const oldDraft = "previous private draft marker";
  const original = new HabitStore(path);
  original.record({ source: "template", id: "daily", repoPath, event: "adopted" });
  original.close();
  const db = new Database(path);
  db.query("UPDATE habit_events SET example_text = ?").run(oldDraft);
  db.exec("PRAGMA user_version = 1");
  db.close();
  const updated = new HabitStore(path);
  try {
    expect(updated.recentExamples(repoPath)).toEqual([]);
    expect(HabitStore.scoreFor(updated.scores([{ source: "template", id: "daily" }], repoPath),
      { source: "template", id: "daily" })).toBeGreaterThan(0);
    expect(await Bun.file(path).text()).not.toContain(oldDraft);
  } finally {
    updated.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("clearing habits removes persistent events and in-memory examples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  const store = new HabitStore(path);
  try {
    const prompt = { source: "template", id: "daily" };
    store.record({ ...prompt, repoPath, event: "adopted", text: "Fixture example" });
    expect(HabitStore.scoreFor(store.scores([prompt], repoPath), prompt)).toBeGreaterThan(0);
    expect(store.recentExamples(repoPath)).toEqual(["Fixture example"]);
    store.clear();
    store.clear();
    expect(store.recentExamples(repoPath)).toEqual([]);
    expect(HabitStore.scoreFor(store.scores([prompt], repoPath), prompt)).toBe(0);
    const reopened = new HabitStore(path);
    try {
      expect(HabitStore.scoreFor(reopened.scores([prompt], repoPath), prompt)).toBe(0);
      expect(reopened.recentExamples(repoPath)).toEqual([]);
    } finally { reopened.close(); }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
