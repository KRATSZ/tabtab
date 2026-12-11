import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HabitStore } from "../src/habits";
import { PromptLibrary, templatesDirectory } from "../src/library";
import { PhraseMissing, PhraseStore } from "../src/phrases";
import { Precompute, type SessionContext } from "../src/precompute";
import { router } from "../src/rpc";

const repo = "/phrase-repo";
const day = 86_400_000;
const marker = ".prompttab-presets-v1";
const phraseText = "先跑失败用例，把完整报错和原因贴出来。";

async function fixture(run: (context: {
  home: string; directory: string; habits: HabitStore; phrases: PhraseStore; advance: (days: number) => void;
}) => void | Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "pt-phrases-"));
  const directory = templatesDirectory(home);
  let time = 60 * day;
  const habits = new HabitStore(join(home, "habits.sqlite"), () => time);
  try {
    await run({ home, directory, habits, phrases: new PhraseStore(home, habits), advance: days => { time += days * day; } });
  } finally {
    habits.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test("creates, updates and deletes private Markdown phrases with safe unique slugs and atomic replacement", () =>
  fixture(({ home, directory, habits, phrases }) => {
    const first = phrases.save({ name: 'Café: "Go!"', text: "第一行\r\n第二行" });
    expect(first).toEqual({ id: "cafe-go.md", name: 'Café: "Go!"', text: "第一行\n第二行", origin: "user" });
    expect(phrases.save({ name: "cafe go", text: "重复名称" }).id).toBe("cafe-go-2.md");
    const chinese = phrases.save({ name: "只改范围", text: "只改当前文件" });
    expect(chinese.id).toMatch(/^[a-z0-9-]+\.md$/);
    const file = join(directory, first.id);
    const fd = openSync(file, "r");
    try {
      const old = readFileSync(file, "utf8");
      chmodSync(file, 0o644);
      const edited = phrases.save({ id: first.id, name: "新名称", text: "---\n保留原文" });
      expect(edited).toEqual({ ...first, name: "新名称", text: "---\n保留原文" });
      expect(readFileSync(fd, "utf8")).toBe(old);
      expect(readFileSync(file, "utf8")).toContain('trigger: "/"\norigin: "user"');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(readdirSync(directory).filter(name => name.startsWith("."))).toEqual([marker]);
      expect(phrases.list()).toContainEqual(edited);
    } finally { closeSync(fd); }
    phrases.delete(first.id);
    expect(new PhraseStore(home, habits).list().map(item => item.id)).not.toContain(first.id);
    expect(() => phrases.delete(first.id)).toThrow(PhraseMissing);
  }));

test("preseeds an empty library once and never restores deleted presets", () =>
  fixture(({ directory, home, habits, phrases }) => {
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    const entries = phrases.list();
    expect(entries).toHaveLength(9);
    expect(entries.every(entry => entry.origin === "preset")).toBe(true);
    expect(statSync(join(directory, marker)).mode & 0o777).toBe(0o600);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    for (const entry of entries) phrases.delete(entry.id);
    expect(new PhraseStore(home, habits).list()).toEqual([]);
    expect(readdirSync(directory)).toEqual([marker]);
  }));

test("legacy templates stay searchable and explicit edits convert JSON to managed Markdown", () =>
  fixture(async ({ directory, home, habits, phrases }) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "旧模板.json"), JSON.stringify({ name: "保留模板", description: "旧说明", text: "原来正文", trigger: "$" }));
    expect(phrases.list()).toEqual([{ id: "旧模板.json", name: "保留模板", text: "原来正文", origin: "user" }]);
    const saved = phrases.save({ id: "旧模板.json", name: "新模板", text: "新正文" });
    expect(saved.id).toBe("phrase.md");
    expect(readFileSync(join(directory, saved.id), "utf8")).toContain('description: "旧说明"');
    expect(readdirSync(directory).sort()).toEqual([marker, saved.id]);
    const library = new PromptLibrary(home, habits, () => {}, 5);
    try {
      expect(await library.search("新模板", "/", repo)).toEqual([{
        id: saved.id, name: saved.name, text: saved.text, source: "template", description: "旧说明",
      }]);
    } finally { library.close(); }
  }));

test("refuses traversal and symlinks at the file, marker, template directory and parent", () =>
  fixture(({ directory, home, phrases }) => {
    phrases.initialize();
    const target = join(home, "untouched.md");
    writeFileSync(target, "keep");
    symlinkSync(target, join(directory, "linked.md"));
    expect(phrases.list().some(item => item.id === "linked.md")).toBe(false);
    for (const id of ["linked.md", "../untouched.md", "..\\untouched.md", "/untouched.md"]) {
      expect(() => phrases.save({ id, name: "New", text: "overwrite" })).toThrow();
      expect(() => phrases.delete(id)).toThrow();
    }
    expect(readFileSync(target, "utf8")).toBe("keep");
    rmSync(join(directory, marker));
    symlinkSync(target, join(directory, marker));
    expect(() => phrases.list()).toThrow("Unsafe phrase file");

    const moved = join(home, "moved");
    renameSync(directory, moved);
    symlinkSync(moved, directory);
    expect(() => phrases.list()).toThrow("Unsafe phrase directory");
    const support = dirname(directory);
    const movedSupport = join(home, "moved-support");
    renameSync(support, movedSupport);
    symlinkSync(movedSupport, support);
    expect(() => phrases.list()).toThrow("Unsafe phrase directory");
  }));

test("discovery clusters variants, uses the newest sentence, and suppresses twice-dismissed candidates across variants", () =>
  fixture(({ phrases, habits, advance }) => {
    habits.recordSuggestion({ repoPath: repo, event: "ignored", text: phraseText });
    habits.recordSuggestion({ repoPath: repo, event: "corrected",
      text: phraseText + "先跑失败用例，把报错和原因贴出来。", eventId: "once" });
    habits.recordSuggestion({ repoPath: repo, event: "corrected", text: phraseText, eventId: "once" });
    advance(1);
    habits.recordSuggestion({ repoPath: repo, event: "adopted", text: "先跑失败用例，把报错和原因贴出来。" });
    expect(phrases.suggestions(repo)[0]).toMatchObject({ count: 2 });
    advance(1);
    habits.recordSuggestion({ repoPath: repo, event: "corrected", text: "上下文无关。先跑失败用例，把完整报错和原因贴出来！" });
    const [suggestion] = phrases.suggestions(repo);
    expect(suggestion.text).toBe("先跑失败用例，把完整报错和原因贴出来！");
    expect(suggestion.count).toBe(3);
    expect(suggestion.similarity).toBeGreaterThanOrEqual(0.6);
    expect(suggestion.similarity).toBeLessThan(1);
    expect(phrases.suggestions("/elsewhere")).toEqual([]);
    phrases.dismiss(repo, suggestion.id);
    expect(phrases.suggestions(repo)).toEqual([suggestion]);
    advance(1);
    habits.recordSuggestion({ repoPath: repo, event: "adopted", text: "先跑失败用例，把完整报错和原因都贴出来！" });
    const [variant] = phrases.suggestions(repo);
    expect(variant.id).not.toBe(suggestion.id);
    phrases.dismiss(repo, variant.id);
    expect(phrases.suggestions(repo)).toEqual([]);
    habits.clear();
    for (let index = 0; index < 3; index++) habits.recordSuggestion({ repoPath: repo, event: "corrected", text: phraseText });
    expect(phrases.suggestions(repo)).toHaveLength(1);
  }));

test("30-day counts survive sample eviction and existing phrases and expired matches are suppressed", () =>
  fixture(({ phrases, habits, advance }) => {
    for (const text of ["RUN the test, then show the failure.", "Run the test; THEN show the failure!"])
      habits.recordSuggestion({ repoPath: repo, event: "adopted", text });
    advance(1);
    for (let index = 0; index < 20; index++)
      habits.recordSuggestion({ repoPath: repo, event: "adopted", text: String.fromCodePoint(0x4e00 + index).repeat(7) });
    expect(habits.briefSamples(repo, 20).some(sample => sample.text.includes("failure"))).toBe(false);
    habits.recordSuggestion({ repoPath: repo, event: "corrected", text: "Run the test then show the failure." });
    const [suggestion] = phrases.suggestions(repo);
    expect(suggestion.text).toBe("Run the test then show the failure.");
    const manual = phrases.save({ name: "Existing", text: "Context\nRun the test then show the failure!\nThanks" });
    expect(phrases.suggestions(repo).some(item => item.id === suggestion.id)).toBe(false);
    phrases.delete(manual.id);
    expect(phrases.suggestions(repo)[0].id).toBe(suggestion.id);
    advance(30);
    expect(phrases.suggestions(repo)).toEqual([]);
  }));

test("only the three most frequent candidates appear and accepting inserts a discovered phrase", () =>
  fixture(({ phrases, habits }) => {
    const texts = ["先查数据库迁移。", "Run frontend checks.", "整理接口错误码。", "Compare weekly totals."];
    for (const [index, text] of texts.entries()) {
      for (let count = 0; count <= index + 2; count++) habits.recordSuggestion({ repoPath: repo, event: "adopted", text });
    }
    const candidates = phrases.suggestions(repo);
    expect(candidates.map(item => item.text)).toEqual(texts.slice(1).reverse());
    const created = phrases.accept(repo, candidates[0].id, "My report");
    expect(created).toEqual({ id: "my-report.md", name: "My report", text: texts[3], origin: "discovered" });
    expect(phrases.suggestions(repo).map(item => item.text)).toEqual(texts.slice(0, 3).reverse());
    expect(phrases.list()).toContainEqual(created);
  }));

test("v3 migrates transactionally to v5 and backfills only recent samples without changing existing rows", () =>
  fixture(({ home }) => {
    const path = join(home, "v3.sqlite");
    const db = new Database(path);
    const hash = createHash("sha256").update(repo).digest("hex");
    db.exec(`
      CREATE TABLE habit_events (
        sequence INTEGER PRIMARY KEY, source TEXT NOT NULL, prompt_id TEXT NOT NULL, repo_hash TEXT NOT NULL,
        event TEXT NOT NULL, occurred_at INTEGER NOT NULL, example_text TEXT, event_id TEXT UNIQUE
      );
      CREATE TABLE suggestion_samples (repo_hash TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, occurred_at INTEGER NOT NULL);
      PRAGMA user_version = 3;
    `);
    db.query("INSERT INTO habit_events VALUES (1, 'template', 'existing.md', ?, 'adopted', ?, NULL, 'keep-id')")
      .run(hash, 60 * day);
    for (const time of [day, 59 * day, 60 * day, 60 * day])
      db.query("INSERT INTO suggestion_samples VALUES (?, 'adopted', ?, ?)").run(hash, phraseText, time);
    const oldEvents = db.query("SELECT * FROM habit_events").all();
    const oldSamples = db.query("SELECT * FROM suggestion_samples").all();
    db.close();

    for (let reopen = 0; reopen < 2; reopen++) {
      const habits = new HabitStore(path, () => 60 * day);
      const check = new Database(path, { readonly: true });
      try {
        expect(check.query("PRAGMA user_version").get()).toEqual({ user_version: 5 });
        expect(check.query("SELECT * FROM habit_events").all()).toEqual(oldEvents);
        expect(check.query("SELECT * FROM suggestion_samples").all()).toEqual(oldSamples);
        expect(check.query("SELECT SUM(count) AS total, typeof(fingerprint) AS type FROM phrase_occurrences").get())
          .toEqual({ total: 3, type: "blob" });
        expect(habits.phraseSuggestions(repo, [])[0].text).toBe(phraseText);
        if (reopen) {
          habits.clear();
          expect(check.query("SELECT * FROM phrase_occurrences").all()).toEqual([]);
        }
      } finally { check.close(); habits.close(); }
    }
  }));

test("all six phrase RPCs validate parameters and return the saved or discovered data", () =>
  fixture(async ({ habits, phrases }) => {
    const compute = new Precompute([]);
    const route = router(compute, undefined, { phrases });
    const call = async (method: string, params?: unknown) =>
      JSON.parse((await route(JSON.stringify({ jsonrpc: "2.0", method: "phrases." + method, id: 1, params })))!);
    try {
      for (const [method, params] of [
        ["list", []], ["list", { unexpected: 1 }],
        ["save", { id: "../out.md", name: "Name", text: "Text" }],
        ["save", { id: null, name: "Name", text: "Text" }],
        ["save", { name: "a\nb", text: "Text" }],
        ["save", { name: "Name", text: "😀".repeat(1001) }],
        ["save", { name: "Name", text: "  " }],
        ["delete", { id: ".prompttab-presets-v1" }],
        ["suggestions", { repoPath: "relative" }],
        ["accept", { repoPath: repo, candidateId: "x" }],
        ["accept", { repoPath: repo, candidateId: "a".repeat(64), name: 42 }],
        ["dismiss", { repoPath: "relative", candidateId: "a".repeat(64) }],
      ] as const) expect((await call(method, params)).error.code).toBe(-32602);
      expect((await call("list")).result.entries).toHaveLength(9);
      const saved = (await call("save", { name: "RPC note", text: "😀".repeat(1000) })).result.entry;
      expect(saved.id).toBe("rpc-note.md");
      expect((await call("delete", { id: saved.id })).result.ok).toBe(true);
      expect((await call("delete", { id: saved.id })).error.code).toBe(-32602);

      for (let index = 0; index < 3; index++) habits.recordSuggestion({ repoPath: repo, event: "corrected", text: phraseText });
      const [candidate] = (await call("suggestions", { repoPath: repo })).result.candidates;
      expect((await call("dismiss", { repoPath: repo, candidateId: candidate.id })).result.ok).toBe(true);
      expect((await call("accept", { repoPath: repo, candidateId: candidate.id })).result.entry.origin).toBe("discovered");
      expect((await call("suggestions", { repoPath: repo })).result.candidates).toEqual([]);
    } finally { compute.close(); }
  }));

test("model habits include five ranked personal phrases, preserve existing top entries and scrub secrets", () =>
  fixture(async ({ directory, home, phrases, habits }) => {
    const pinned = phrases.save({ name: "Scored phrase", text: "说清流程\nBearer fixture-secret" });
    habits.record({ repoPath: repo, source: "template", id: pinned.id, event: "adopted" });
    const ordered = ["older personal", "recent one", "recent two", "recent three", "recent four"];
    for (const [index, name] of ordered.entries()) {
      const entry = phrases.save({ name, text: "正文 " + index });
      const time = new Date((100 + index) * 1000);
      utimesSync(join(directory, entry.id), time, time);
    }
    const seedRepo = "/discovery-fixture";
    for (let index = 0; index < 3; index++)
      habits.recordSuggestion({ repoPath: seedRepo, event: "corrected", text: "确认修复后再回报结果。" });
    const discovered = phrases.accept(seedRepo, phrases.suggestions(seedRepo)[0].id, "Recent discovered");
    const time = new Date(105_000);
    utimesSync(join(directory, discovered.id), time, time);
    const skills = join(home, ".codex/skills/old-skill");
    mkdirSync(skills, { recursive: true });
    writeFileSync(join(skills, "SKILL.md"), "---\nname: old-skill\ndescription: Keep existing ranking\n---\n");
    habits.record({ repoPath: repo, source: "skill", id: "old-skill", event: "adopted" });
    const library = new PromptLibrary(home, habits, () => {});
    let modelInput = "";
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      modelInput = JSON.parse(String(init?.body)).messages.find((m: { role: string }) => m.role === "user")?.content;
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        status_line: "测试", next_prompts: ["跑一遍现有测试"], compact_brief: "测试", recap_note: "测试",
      }) } }] });
    }) as typeof fetch;
    const compute = new Precompute([], { API_KEY: "fixture-key" }, 10, 0, fetcher, undefined, undefined, { habits, library, phrases });
    try {
      const context: SessionContext = { sessionKey: "phrase-context", draftText: "请检查我的新功能" };
      const deadline = Date.now() + 1500;
      compute.get(repo, context);
      while (!modelInput && Date.now() < deadline) await Bun.sleep(5);
      expect(modelInput).toContain("[habits]\n用户常用的提示词模板");
      expect(modelInput).toContain("- Scored phrase：说清流程 [REDACTED]");
      expect(modelInput).toContain("- recent four：正文 4");
      expect(modelInput).toContain("- Recent discovered：确认修复后再回报结果。");
      expect(modelInput).toContain("- recent two：正文 2");
      expect(modelInput).not.toContain("recent one");
      expect(modelInput).toContain("- old-skill：Keep existing ranking");
      expect(modelInput).not.toContain("older personal");
      expect(modelInput).not.toContain("先给方案");
      expect(modelInput).not.toContain("fixture-secret");
    } finally { compute.close(); library.close(); }
  }));

test("a repeated phrase after the dismissal decay starts a fresh count", () =>
  fixture(({ phrases, habits, advance }) => {
    const send = () => habits.recordSuggestion({ repoPath: repo, event: "corrected", text: phraseText });
    send();
    expect(phrases.suggestions(repo)).toEqual([]);
    send();
    const [candidate] = phrases.suggestions(repo);
    expect(candidate).toMatchObject({ count: 2, similarity: 1 });
    phrases.dismiss(repo, candidate.id);
    phrases.dismiss(repo, candidate.id);
    advance(40);
    send();
    expect(phrases.suggestions(repo)).toEqual([]);
    send();
    const [again] = phrases.suggestions(repo);
    expect(again).toMatchObject({ count: 2, similarity: 1 });
    phrases.dismiss(repo, again.id);
    expect(phrases.suggestions(repo)).toHaveLength(1);
  }));
