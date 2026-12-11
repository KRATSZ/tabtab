import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptionWeight, correctionSimilarity, dismissalWeight, HabitStore } from "../src/habits";

const day = 86_400_000;
const repoPath = "/repository";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function seedLegacyDatabase(path: string, version: 1 | 2, example: string | null) {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE habit_events (
        sequence INTEGER PRIMARY KEY, source TEXT NOT NULL, prompt_id TEXT NOT NULL, repo_hash TEXT NOT NULL,
        event TEXT NOT NULL CHECK (event IN ('adopted', 'edited', 'ignored')),
        occurred_at INTEGER NOT NULL, example_text TEXT, event_id TEXT UNIQUE
      );
      CREATE INDEX habits_prompt ON habit_events(source, prompt_id, event);
      CREATE INDEX habits_repo ON habit_events(repo_hash, event, occurred_at DESC, sequence DESC);
      PRAGMA user_version = ${version};
    `);
    db.query("INSERT INTO habit_events VALUES (17, 'template', 'daily', ?, 'adopted', 1234, ?, 'legacy-17')")
      .run(hash(repoPath), example);
    db.query("INSERT INTO habit_events VALUES (19, 'template', 'daily', ?, 'ignored', 1234, NULL, 'legacy-19')")
      .run(hash("/other"));
  } finally { db.close(); }
}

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
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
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
  seedLegacyDatabase(path, 1, oldDraft);
  const updated = new HabitStore(path, () => 1234);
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

test("v2 to v5 preserves rows, indexes, scores and existing event IDs, and accepts dismissals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  seedLegacyDatabase(path, 2, null);
  const store = new HabitStore(path, () => 1234);
  try {
    const prompt = { source: "template", id: "daily" };
    expect(HabitStore.scoreFor(store.scores([prompt], repoPath), prompt)).toBe(1 / 4);
    store.recordSuggestion({ repoPath, event: "corrected", text: "Duplicate legacy ID", eventId: "legacy-17" });
    store.recordSuggestion({ repoPath, event: "dismissed", text: "Dismiss this full suggestion", eventId: "event-20" });
    expect(store.briefSamples(repoPath, 6)).toEqual([]);
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
      expect(db.query("SELECT * FROM habit_events ORDER BY sequence").all()).toEqual([
        { sequence: 17, source: "template", prompt_id: "daily", repo_hash: hash(repoPath),
          event: "adopted", occurred_at: 1234, example_text: null, event_id: "legacy-17" },
        { sequence: 19, source: "template", prompt_id: "daily", repo_hash: hash("/other"),
          event: "ignored", occurred_at: 1234, example_text: null, event_id: "legacy-19" },
        { sequence: 20, source: "brief", prompt_id: hash("Dismiss this full suggestion").slice(0, 16), repo_hash: hash(repoPath),
          event: "dismissed", occurred_at: 1234, example_text: null, event_id: "event-20" },
      ]);
      expect(db.query("SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'habits_%' ORDER BY name").all())
        .toEqual([{ name: "habits_phrase_dismissals" }, { name: "habits_prompt" }, { name: "habits_repo" }]);
    } finally { db.close(); }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("suggestion feedback persists complete scrubbed adoptions and reopens bounded examples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  const store = new HabitStore(path, () => 1234);
  const prefix = "😀".repeat(290) + " ";
  const suggestion = prefix + 'TOKEN="do-not-save-adoption-secret"' + "，再跑验证";
  const corrected = "检查中文报错\nBearer correction-secret";
  try {
    store.recordSuggestion({ repoPath, event: "corrected", text: corrected, eventId: "once" });
    store.recordSuggestion({ repoPath, event: "ignored", text: suggestion });
    store.record({ repoPath, source: "template", id: "daily", event: "adopted", text: "Library example" });
    store.recordSuggestion({ repoPath, event: "adopted", text: suggestion });
    store.recordSuggestion({ repoPath, event: "corrected", text: "Duplicate correction", eventId: "once" });
    expect(store.briefSamples(repoPath, 1)).toEqual([{ kind: "corrected", text: "检查中文报错\n[REDACTED]" }]);
    expect(store.briefSamples(repoPath, 0)).toEqual([]);
    const truncated = prefix + "[REDACTED";
    expect([...truncated]).toHaveLength(300);
    expect(store.briefSamples(repoPath, 6)).toEqual([
      { kind: "corrected", text: "检查中文报错\n[REDACTED]" }, { kind: "adopted", text: truncated },
    ]);
    expect(store.recentExamples(repoPath)).toEqual([truncated, "Library example"]);
    const reopened = new HabitStore(path);
    try { expect(reopened.recentExamples(repoPath)).toEqual([truncated]); }
    finally { reopened.close(); }
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("SELECT text FROM suggestion_samples WHERE kind = 'adopted'").get())
        .toEqual({ text: prefix + "[REDACTED]，再跑验证" });
      expect(db.query("SELECT event, prompt_id FROM habit_events WHERE source = 'brief' ORDER BY sequence").all()).toEqual([
        { event: "edited", prompt_id: hash(corrected).slice(0, 16) },
        { event: "ignored", prompt_id: hash(suggestion).slice(0, 16) },
        { event: "adopted", prompt_id: hash(suggestion).slice(0, 16) },
      ]);
    } finally { db.close(); }
    const contents = await Bun.file(path).text();
    expect(contents).not.toContain("adoption-secret");
    expect(contents).not.toContain("correction-secret");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("suggestion samples share a 20-row cap per repository, pruning the oldest regardless of kind", () => {
  const store = new HabitStore(":memory:", () => 1234);
  try {
    const texts = Array.from({ length: 22 }, (_, index) => `Sample ${index}`);
    store.recordSuggestion({ repoPath: "/other", event: "adopted", text: "Keep other repo" });
    texts.forEach((text, index) => store.recordSuggestion({
      repoPath, event: index === 0 || index === 2 ? "corrected" : "adopted", text,
    }));
    expect(store.briefSamples(repoPath, 100).map(sample => sample.text)).toEqual([
      texts[2], ...texts.slice(3).reverse(),
    ]);
    expect(store.briefSamples("/other", 6)).toEqual([{ kind: "adopted", text: "Keep other repo" }]);
  } finally { store.close(); }
});

test("clearing habits removes persistent events and in-memory examples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-habits-"));
  const path = join(dir, "habits.sqlite");
  const store = new HabitStore(path);
  try {
    const prompt = { source: "template", id: "daily" };
    store.record({ ...prompt, repoPath, event: "adopted", text: "Fixture example" });
    store.recordSuggestion({ repoPath, event: "adopted", text: "Fixture adoption" });
    store.recordSuggestion({ repoPath, event: "corrected", text: "Fixture correction" });
    expect(HabitStore.scoreFor(store.scores([prompt], repoPath), prompt)).toBeGreaterThan(0);
    expect(store.recentExamples(repoPath)).toEqual(["Fixture adoption", "Fixture example"]);
    store.clear();
    store.clear();
    expect(store.recentExamples(repoPath)).toEqual([]);
    expect(store.briefSamples(repoPath, 6)).toEqual([]);
    expect(HabitStore.scoreFor(store.scores([prompt], repoPath), prompt)).toBe(0);
    const reopened = new HabitStore(path);
    try {
      expect(HabitStore.scoreFor(reopened.scores([prompt], repoPath), prompt)).toBe(0);
      expect(reopened.recentExamples(repoPath)).toEqual([]);
      expect(reopened.briefSamples(repoPath, 6)).toEqual([]);
    } finally { reopened.close(); }
    expect(await Bun.file(path).text()).not.toContain("Fixture correction");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("grades normalized Unicode edits and decays dismissals in ten-day steps", () => {
  expect(correctionSimilarity("abcdefghij", "abcdefghiX")).toBe(0.9);
  expect(correctionSimilarity("abcdefghij", "abcdefXXXX")).toBe(0.6);
  expect(correctionSimilarity("🟢你好", "🟢你好呀")).toBe(0.75);
  expect([null, 0.9, 0.85, 0.6, 0.59].map(adoptionWeight)).toEqual([1, 1.5, 0.8, 0.8, 0.5]);
  expect([0, 30, 39, 40, 50].map(days => dismissalWeight(days * day))).toEqual([1, 1, 1, 0.5, 0.25]);
});

test("weights the linked adoption once and stores only correction metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prompt-tab-feedback-"));
  const path = join(dir, "habits.sqlite");
  let now = 60 * day;
  const store = new HabitStore(path, () => now);
  try {
    const cases = [
      ["high", "abcdefghij", "abcdefghiX", 1.5],
      ["mid", "klmnopqrst", "klmnopXXXX", 0.8],
      ["low", "0123456789", "01234XXXXX", 0.5],
    ] as const;
    for (const [id, original, edited] of cases) {
      store.recordSuggestion({ repoPath, event: "adopted", text: original, eventId: id });
      const correction = { repoPath, event: "corrected", text: edited, eventId: id + "-edit", adoptionId: id, editedTimes: 3 } as const;
      store.recordSuggestion(correction);
      store.recordSuggestion(correction);
    }
    const prompts = cases.map(([, text]) => ({ source: "brief", id: hash(text).slice(0, 16) }));
    const scores = store.scores(prompts, repoPath);
    expect(prompts.map(prompt => HabitStore.scoreFor(scores, prompt))).toEqual(cases.map(([, , , weight]) => 2 * weight / (1 + 2 * weight)));
    expect(store.phraseSuggestions(repoPath, [])).toEqual([]);
    now += 2 * day;
    store.recordSuggestion({ repoPath, event: "corrected", text: "Independent submitted example" });
    const db = new Database(path, { readonly: true });
    try {
      expect(db.query("SELECT edited_times, last_edit_days_ago FROM sample_feedback ORDER BY adoption_sequence").all())
        .toEqual(Array(3).fill({ edited_times: 3, last_edit_days_ago: 2 }));
    } finally { db.close(); }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
