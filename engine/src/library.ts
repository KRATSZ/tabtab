import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { readPart } from "./adapters";
import { HabitStore, type PromptIdentity } from "./habits";

export type LibraryTrigger = "/" | "$";
export interface LibraryPrompt extends PromptIdentity {
  name: string;
  description: string;
  text: string;
}

type Source = "skill" | "command" | "project-command" | "template";
export type PhraseOrigin = "preset" | "user" | "discovered";
interface Entry { stamp: string; prompt?: LibraryPrompt; trigger?: LibraryTrigger }
interface Root {
  path: string;
  source: Source;
  entries: Map<string, Entry>;
  pending?: Promise<void>;
  scanned?: boolean;
}

const maxFileBytes = 64 * 1024;
export const templatesDirectory = (home: string) => join(home, "Library/Application Support/PromptTab/templates");
const asObject = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const line = (value: string) => value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim().slice(0, 512);

function markdown(text: string) {
  const lines = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n").split("\n");
  if (lines[0]?.trimEnd() !== "---") return { meta: {}, body: lines.join("\n") };
  const end = lines.findIndex((item, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(item));
  if (end < 0) throw new Error("Unclosed frontmatter");
  const yaml = lines.slice(1, end).join("\n");
  const meta = yaml.trim() ? asObject(Bun.YAML.parse(yaml)) : {};
  if (!meta) throw new Error("Expected frontmatter object");
  return { meta, body: lines.slice(end + 1).join("\n") };
}

function parse(source: Source, id: string, raw: string, json: boolean): {
  prompt: LibraryPrompt; trigger: LibraryTrigger; origin?: PhraseOrigin;
} {
  if (!raw.trim()) throw new Error("Empty file");
  const decoded: unknown = json ? JSON.parse(raw.replace(/^\uFEFF/, "")) : undefined;
  const jsonObject = asObject(decoded);
  const document = json ? { meta: jsonObject, body: jsonObject?.text } : markdown(raw);
  const { meta } = document;
  if (!meta || (meta.name !== undefined && typeof meta.name !== "string") ||
      (meta.description !== undefined && typeof meta.description !== "string")) throw new Error("Invalid metadata");
  const defaultName = source === "template" ? basename(id, extname(id)) : id;
  const customName = source === "skill" || source === "template" ? meta.name as string | undefined : undefined;
  const name = line(customName ?? defaultName);
  const description = line((meta.description as string | undefined) ?? "");
  if (!name || (source === "skill" && (!meta.name || !description))) throw new Error("Missing name or description");
  if (source === "template") {
    const trigger = meta.trigger ?? "/";
    if ((trigger !== "/" && trigger !== "$") || typeof document.body !== "string") throw new Error("Invalid template");
    const text = document.body.replaceAll("\r\n", "\n").trim();
    if (!text || /[\p{Cc}\u2028\u2029]/u.test(text.replace(/[\n\t]/g, ""))) throw new Error("Invalid template body");
    const origin = meta.origin === "preset" || meta.origin === "discovered" ? meta.origin : "user";
    return { trigger, origin, prompt: { source, id, name, description, text } };
  }
  if (/\s|[\p{Cc}/$]/u.test(name)) throw new Error("Invalid invocation name");
  const trigger = source === "skill" ? "$" : "/";
  return { trigger, prompt: { source, id, name, description, text: trigger + name } };
}

export function parseTemplate(id: string, raw: string) {
  return parse("template", id, raw, extname(id) === ".json");
}

function match(query: string, { name, description, id, source }: LibraryPrompt) {
  const names = [name.toLowerCase()];
  if (id !== name && source !== "project-command") names.push(id.toLowerCase());
  if (!query || names.some(value => value.startsWith(query))) return 2;
  if (description.toLowerCase().includes(query)) return 1;
  const letters = Array.from(query);
  return names.some(value => {
    let index = 0;
    for (const character of value) {
      if (character === letters[index] && ++index === letters.length) return true;
    }
    return false;
  }) ? 1 : 0;
}

export class PromptLibrary {
  private readonly roots = new Map<string, Root>();
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly home: string, private readonly habits: HabitStore,
              private readonly warn = (message: string) => console.warn(message), intervalMs = 1500) {
    for (const [path, source] of this.globalRoots()) this.refresh(this.root(path, source));
    this.timer = setInterval(() => {
      for (const root of this.roots.values()) void this.refresh(root);
    }, intervalMs);
    this.timer.unref();
  }

  close() { clearInterval(this.timer); }

  private globalRoots(): [string, Source][] {
    return [
      [join(this.home, ".codex/skills"), "skill"],
      [join(this.home, ".claude/commands"), "command"],
      [templatesDirectory(this.home), "template"],
    ];
  }

  private root(path: string, source: Source): Root {
    const key = JSON.stringify([source, path]);
    let root = this.roots.get(key);
    if (!root) {
      root = { path, source, entries: new Map() };
      this.roots.set(key, root);
    }
    return root;
  }

  private refresh(root: Root): Promise<void> {
    return root.pending ??= this.scan(root).finally(() => {
      root.scanned = true;
      root.pending = undefined;
    });
  }

  private async scan(root: Root) {
    const { path, source } = root;
    const isProject = source === "project-command";
    const previous = root.entries;
    const next = new Map<string, Entry>();
    try {
      if (source === "template") {
        // None of the three application-support components may redirect the library.
        for (let ancestor = dirname(path), remaining = 3; remaining > 0; ancestor = dirname(ancestor), remaining--) {
          if (!(await lstat(ancestor)).isDirectory()) {
            root.entries = next;
            return;
          }
        }
      }
      if (isProject && !(await lstat(join(path, ".."))).isDirectory()) {
        root.entries = next;
        return;
      }
      if (!(await lstat(path)).isDirectory()) {
        root.entries = next;
        return;
      }
      for (const child of await readdir(path, { withFileTypes: true })) {
        if (child.name.startsWith(".") || child.name.length > 255 || /[\p{Cc}]/u.test(child.name)) continue;
        const ext = extname(child.name);
        if (source === "skill" ? !child.isDirectory() :
            !child.isFile() || (ext !== ".md" && (source !== "template" || ext !== ".json"))) continue;
        const file = source === "skill" ? join(path, child.name, "SKILL.md") : join(path, child.name);
        try {
          const stat = await lstat(file, { bigint: true });
          if (!stat.isFile()) continue;
          const stamp = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
          const cached = previous.get(file);
          if (cached?.stamp === stamp) {
            next.set(file, cached);
            continue;
          }
          try {
            const id = source === "skill" || source === "template" ? child.name : basename(child.name, ext);
            const raw = await readPart(file, maxFileBytes);
            const entry = parse(source, id, raw, source === "template" && ext === ".json");
            if (isProject && entry.prompt) {
              entry.prompt.id = createHash("sha256").update(path).update("\0").update(id).digest("hex");
            }
            next.set(file, { stamp, ...entry });
          } catch {
            this.warn(`Prompt Tab skipped an invalid ${source} entry`);
            next.set(file, { stamp });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            this.warn(`Prompt Tab could not read a ${source} entry`);
        }
      }
      root.entries = next;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") root.entries = next;
      else this.warn(`Prompt Tab could not scan the ${source} directory`);
    }
  }

  private async candidates(repo: string, trigger?: LibraryTrigger) {
    const roots = [...this.globalRoots(), [join(repo, ".claude/commands"), "project-command"] as const]
      .map(([path, source]) => this.root(path, source));
    await Promise.all(roots.map(root => root.pending ?? (root.scanned ? undefined : this.refresh(root))));
    const candidates = roots.flatMap(root => [...root.entries.values()]
      .flatMap(entry => entry.prompt && (!trigger || entry.trigger === trigger) ? [entry.prompt] : []));
    const projectNames = new Set(candidates.filter(prompt => prompt.source === "project-command").map(prompt => prompt.name));
    return candidates.filter(prompt => prompt.source !== "command" || !projectNames.has(prompt.name));
  }

  async topEntries(repo: string, limit = 5, personalIds?: ReadonlySet<string>): Promise<Pick<LibraryPrompt, "name" | "description">[]> {
    const candidates = await this.candidates(repo);
    const scores = this.habits.scores(candidates, repo);
    return candidates.map(prompt => ({ prompt, score: HabitStore.scoreFor(scores, prompt) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || a.prompt.name.localeCompare(b.prompt.name))
      .slice(0, Math.max(0, limit))
      .filter(({ prompt }) => prompt.source !== "template" || !personalIds?.has(prompt.id))
      .map(({ prompt: { name, description } }) => ({
        name: Array.from(name).slice(0, 80).join(""), description: Array.from(description).slice(0, 160).join(""),
      }));
  }

  async search(query: string, trigger: LibraryTrigger, repo: string): Promise<LibraryPrompt[]> {
    const candidates = await this.candidates(repo, trigger);
    const lowerQuery = query.toLowerCase();
    const matched = candidates.map(prompt => ({ prompt, match: match(lowerQuery, prompt) })).filter(item => item.match > 0);
    const scores = this.habits.scores(matched.map(item => item.prompt), repo);
    return matched.sort((a, b) =>
      HabitStore.scoreFor(scores, b.prompt) - HabitStore.scoreFor(scores, a.prompt) ||
      b.match - a.match || a.prompt.name.localeCompare(b.prompt.name) ||
      a.prompt.source.localeCompare(b.prompt.source) || a.prompt.id.localeCompare(b.prompt.id))
      .slice(0, 8).map(item => item.prompt);
  }
}
