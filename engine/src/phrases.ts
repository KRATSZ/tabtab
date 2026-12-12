import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { HabitStore, type PhraseSuggestion } from "./habits";
import { parseTemplate, templatesDirectory, type PhraseOrigin } from "./library";
import { phraseFingerprint, phraseSentences } from "./phrase-discovery";

const marker = ".prompttab-presets-v1";
// Darwin O_EXLOCK uses the same advisory locking mechanism as MainlineStore.
const darwinExclusiveLock = 0x20;
const maxTemplateBytes = 64 * 1024;
const unsafeText = /[\p{Cc}\u2028\u2029]/u;

export const validPhraseId = (value: unknown): value is string =>
  typeof value === "string" && Buffer.byteLength(value) <= 255 && !value.startsWith(".") &&
  !/[/\\]/u.test(value) && !unsafeText.test(value) && /\.(md|json)$/u.test(value);
export const validPhraseName = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && Array.from(value).length <= 80 && !unsafeText.test(value);
export const validPhraseText = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && Array.from(value).length <= 1000 &&
  !unsafeText.test(value.replace(/\r\n|[\n\t]/g, ""));

const presets = [
  ["先给方案", "先给方案，确认后再动手改代码。"],
  ["测试到全绿", "跑一遍现有测试，把失败的逐个修掉，修完再跑一遍确认全绿。"],
  ["说清改动", "改完用大白话告诉我改了哪些文件、为什么这么改。"],
  ["先定位问题", "先别改代码，读一遍相关代码后告诉我问题出在哪。"],
  ["只改指定范围", "只改我说的范围，不要顺手重构别的地方。"],
  ["贴完整报错", "出错时把完整报错和你判断的原因一起贴出来。"],
  ["核实不确定项", "把已经核实的和你推测的分开说，不确定的地方说明还缺什么证据。"],
  ["检查旧数据", "检查这次改动是否兼容已有数据，用一条旧数据走一遍正常流程。"],
  ["最小改动修复", "先找到根因，用最小改动修好，再验证原来的操作能走通。"],
] as const;

export interface Phrase {
  id: string;
  name: string;
  text: string;
  origin: PhraseOrigin;
}

interface StoredPhrase extends Phrase {
  description: string;
  modified: number;
}

export class PhraseMissing extends Error {}

function info(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function safeFile(path: string) {
  const stat = info(path);
  if (stat && (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1)) {
    throw new Error("Unsafe phrase file");
  }
  return stat;
}

function writePhraseFile(path: string, contents: string, replace: boolean) {
  const temporary = join(dirname(path), ".phrase-" + randomUUID());
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, contents);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const current = safeFile(path);
    if (replace && !current) throw new PhraseMissing();
    if (!replace && current) throw new Error("Phrase already exists");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function safeDirectory(path: string, privateDirectory: boolean) {
  let stat = info(path);
  if (!stat) {
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    stat = lstatSync(path);
  }
  if (!stat.isDirectory() || (privateDirectory && stat.uid !== process.getuid())) {
    throw new Error("Unsafe phrase directory");
  }
  if (privateDirectory && (stat.mode & 0o777) !== 0o700) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (fstatSync(fd).uid !== process.getuid()) throw new Error("Unsafe phrase directory");
      fchmodSync(fd, 0o700);
    } finally { closeSync(fd); }
  }
}

function contents({ name, text, origin }: Phrase, description = "") {
  return [
    "---",
    "name: " + JSON.stringify(name),
    ...(description ? ["description: " + JSON.stringify(description)] : []),
    'trigger: "/"',
    "origin: " + JSON.stringify(origin),
    "---",
    text,
    "",
  ].join("\n");
}

function slug(name: string) {
  return name.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-").slice(0, 64).replace(/^-|-$/g, "") || "phrase";
}

function readPhrase(path: string): StoredPhrase {
  if (!safeFile(path)) throw new PhraseMissing();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || stat.size > maxTemplateBytes) {
      throw new Error("Unsafe or oversized phrase file");
    }
    const bytes = Buffer.alloc(stat.size);
    const count = readSync(fd, bytes);
    const { prompt, origin } = parseTemplate(basename(path), bytes.subarray(0, count).toString("utf8"));
    const { name, description, id, text } = prompt;
    return { name, description, id, text, origin: origin ?? "user", modified: stat.mtimeMs };
  } finally { closeSync(fd); }
}

const publicPhrase = ({ id, name, text, origin }: StoredPhrase): Phrase => ({ id, name, text, origin });

export class PhraseStore {
  constructor(private readonly home: string, private readonly habits: HabitStore) {}

  initialize() { this.inDirectory(() => {}); }

  private inDirectory<T>(operation: (directory: string) => T): T {
    // The configured home is the trust root (macOS temporary paths can have a /var alias).
    if (!lstatSync(this.home).isDirectory()) throw new Error("Unsafe phrase home");
    const home = realpathSync(this.home);
    const directory = templatesDirectory(home);
    let path = home;
    for (const part of relative(home, dirname(directory)).split(sep)) {
      path = join(path, part);
      safeDirectory(path, false);
    }
    // Managed and standalone engines share this lock, including slug allocation and candidate acceptance.
    const lockPath = join(path, ".prompttab-phrases.lock");
    safeFile(lockPath);
    const lock = process.platform === "darwin" ? openSync(lockPath,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | darwinExclusiveLock, 0o600) : undefined;
    try {
      if (lock !== undefined) {
        const stat = fstatSync(lock);
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw new Error("Unsafe phrase lock");
        fchmodSync(lock, 0o600);
      }
      safeDirectory(directory, true);
      this.seed(directory);
      return operation(directory);
    } finally { if (lock !== undefined) closeSync(lock); }
  }

  private seed(directory: string) {
    const markerPath = join(directory, marker);
    if (safeFile(markerPath)) return;
    if (readdirSync(directory).length) {
      // Mark an existing library as initialized so emptying it later is also respected.
      writePhraseFile(markerPath, "", false);
      return;
    }

    // Publish the whole initial library at once. The empty destination can only
    // be replaced while it stays empty, including when two engines start together.
    const staging = mkdtempSync(join(dirname(directory), ".phrase-presets-"));
    try {
      for (const [index, [name, text]] of presets.entries()) {
        const id = `preset-${index + 1}.md`;
        writePhraseFile(join(staging, id), contents({ id, name, text, origin: "preset" }), false);
      }
      writePhraseFile(join(staging, marker), "", false);
      try { renameSync(staging, directory); }
      catch (error) {
        if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        safeDirectory(directory, true);
      }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }

  private stored(directory: string): StoredPhrase[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      if (!entry.isFile() || !validPhraseId(entry.name)) return [];
      try { return [readPhrase(join(directory, entry.name))]; }
      catch { return []; }
    });
  }

  list(): Phrase[] {
    return this.inDirectory(directory => this.stored(directory)
      .sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id, "en", { numeric: true })).map(publicPhrase));
  }

  private create(directory: string, name: string, text: string, origin: PhraseOrigin, description = "") {
    const base = slug(name);
    for (let index = 1; ; index++) {
      const id = (index === 1 ? base : `${base}-${index}`) + ".md";
      const path = join(directory, id);
      if (info(path)) continue;
      const phrase = { id, name, text, origin };
      writePhraseFile(path, contents(phrase, description), false);
      return phrase;
    }
  }

  save({ id, name, text }: { id?: string; name: string; text: string }): Phrase {
    if ((id !== undefined && !validPhraseId(id)) || !validPhraseName(name) || !validPhraseText(text)) {
      throw new TypeError("Invalid phrase");
    }
    name = name.trim();
    text = text.replaceAll("\r\n", "\n").trim();
    return this.inDirectory(directory => {
      if (id === undefined) return this.create(directory, name, text, "user");
      const path = join(directory, id);
      const old = readPhrase(path);
      if (/^[a-zA-Z0-9-]+\.md$/u.test(id)) {
        const phrase = { id, name, text, origin: old.origin };
        writePhraseFile(path, contents(phrase, old.description), true);
        return phrase;
      }
      // An explicit edit moves a legacy JSON or non-slug filename to a managed Markdown file.
      const phrase = this.create(directory, name, text, old.origin, old.description);
      try {
        if (!safeFile(path)) throw new PhraseMissing();
        unlinkSync(path);
      } catch (error) {
        unlinkSync(join(directory, phrase.id));
        throw error;
      }
      return phrase;
    });
  }

  delete(id: string) {
    if (!validPhraseId(id)) throw new TypeError("Invalid phrase ID");
    this.inDirectory(directory => {
      const path = join(directory, id);
      if (!safeFile(path)) throw new PhraseMissing();
      unlinkSync(path);
    });
  }

  suggestions(repo: string): PhraseSuggestion[] {
    return this.inDirectory(directory => this.suggestionsAt(directory, repo));
  }

  private suggestionsAt(directory: string, repo: string) {
    const saved = this.stored(directory).flatMap(phrase => [
      phraseFingerprint(phrase.text), ...phraseSentences(phrase.text).map(phraseFingerprint),
    ]).filter(Boolean);
    return this.habits.phraseSuggestions(repo, saved);
  }

  accept(repo: string, candidateId: string, name?: string) {
    if (name !== undefined && !validPhraseName(name)) throw new TypeError("Invalid phrase name");
    return this.inDirectory(directory => {
      const candidate = this.suggestionsAt(directory, repo).find(item => item.id === candidateId);
      if (!candidate) throw new PhraseMissing();
      return this.create(directory, name?.trim() ?? candidate.name, candidate.text, "discovered");
    });
  }

  dismiss(repo: string, candidateId: string) {
    this.inDirectory(directory => {
      const candidate = this.suggestionsAt(directory, repo).find(item => item.id === candidateId);
      if (!candidate) throw new PhraseMissing();
      this.habits.dismissPhraseSuggestion(repo, candidate.text);
    });
  }

  topPersonal(repo: string): Phrase[] {
    const phrases = this.inDirectory(directory => this.stored(directory)).filter(phrase => phrase.origin !== "preset")
      .map(phrase => ({ ...phrase, source: "template" }));
    const scores = this.habits.scores(phrases, repo);
    return phrases.sort((a, b) => HabitStore.scoreFor(scores, b) - HabitStore.scoreFor(scores, a) ||
      b.modified - a.modified || a.id.localeCompare(b.id)).slice(0, 5).map(publicPhrase);
  }
}
