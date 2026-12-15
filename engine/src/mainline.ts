import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export type MainlineSource = "files" | "history" | "manual";
export type ProjectMap = { original: string; pinned?: string };
export function validMap(value: unknown, steps: string[]): value is ProjectMap | undefined {
  if (value === undefined) return true;
  const map = value as ProjectMap;
  return !!map && typeof map.original === "string" && map.original.length <= 16384
    && (map.pinned === undefined || steps.includes(map.pinned));
}

export type ProjectNotes = { vision: string; decisions: string };
export function validNotes(value: unknown): value is ProjectNotes {
  const notes = value as ProjectNotes;
  return !!notes && typeof notes.vision === "string" && notes.vision.length <= 500
    && typeof notes.decisions === "string" && notes.decisions.length <= 4000;
}

type Mainline = { notes?: ProjectNotes; map?: ProjectMap; steps: string[]; source: MainlineSource; updatedAt: number };
function revision(entry?: Mainline) {
  // Activity appended by the background watcher is never part of an editable proposal.
  const route = entry?.source === "manual" ? [entry.steps, entry.map] : null;
  return createHash("sha256").update(JSON.stringify([entry?.notes, route])).digest("hex");
}
const maxSteps = 12;
const stepKey = (step: string) => step.replace(/\s/gu, "").toLowerCase();
const validStep = (step: unknown): step is string =>
  typeof step === "string" && Boolean(step.trim()) && (step.match(/\p{Script=Han}/gu) ?? []).length <= 24;

export function validMainlineSteps(steps: unknown): steps is string[] {
  return Array.isArray(steps) && steps.length <= maxSteps && steps.every(validStep);
}

function uniqueSteps(steps: string[]) {
  const seen = new Set<string>();
  return steps.map(step => step.trim()).filter(step => {
    const key = stepKey(step);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function checkFile(fd: number, allowReplaced = false) {
  const file = fstatSync(fd);
  // A reader may still hold the previous JSON inode after rename unlinks it.
  if (!file.isFile() || file.nlink > 1 || (!allowReplaced && file.nlink === 0) || file.uid !== process.getuid?.()) {
    throw new Error("Unsafe mainline path");
  }
}

const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Darwin's O_EXLOCK takes an advisory lock at open, released even if the engine exits.
// Both engine sockets use the same stable lock inode while replacing the JSON inode.
const darwinExclusiveLock = 0x20;

export class MainlineStore {
  constructor(private readonly path: string, private readonly clock = Date.now) {}

  get(repoPath: string): { repoPath: string; steps: string[]; source: MainlineSource; map?: ProjectMap } {
    repoPath = resolve(repoPath);
    const entry = this.read().get(repoPath);
    return { repoPath, steps: entry?.steps ?? [], source: entry?.source ?? "history", ...(entry?.map && { map: entry.map }) };
  }

  project(repo: string) {
    const entry = this.read().get(resolve(repo));
    return { notes: entry?.notes ?? { vision: "", decisions: "" }, revision: revision(entry),
      steps: entry?.source === "manual" ? entry.steps : [], map: entry?.map };
  }

  confirm(repo: string, expected: string, notes: ProjectNotes, steps: string[], pinned?: string) {
    repo = resolve(repo);
    if (!validNotes(notes) || !validMainlineSteps(steps) || uniqueSteps(steps).length !== steps.length
      || steps.some(step => step.length > 160 || /[\p{Cc}]/u.test(step) || step.trim() !== step)
      || (pinned !== undefined && !steps.includes(pinned))) throw new Error("Invalid proposal");
    let saved = false;
    this.transact(entries => {
      const old = entries.get(repo);
      if (revision(old) !== expected) return false;
      const fixed = steps.length > 0 || old?.source === "manual";
      entries.set(repo, { notes, updatedAt: this.clock(),
        source: fixed ? "manual" : old?.source ?? "history",
        steps: fixed ? steps : old?.steps ?? [],
        ...(fixed && { map: { original: old?.map?.original ?? "", pinned } }) });
      saved = true;
      return true;
    });
    return { saved };
  }

  set(repoPath: string, steps: string[], map?: ProjectMap) {
    const clean = uniqueSteps(steps);
    if (!validMap(map, clean)) throw new Error("Invalid roadmap");
    this.transact(entries => {
      entries.set(resolve(repoPath), { notes: entries.get(resolve(repoPath))?.notes, steps: clean, ...(map && { map }), source: "manual", updatedAt: this.clock() });
      return true;
    });
    return { ok: true as const, steps: clean };
  }

  appendDone(repoPath: string, done: string[], source: Exclude<MainlineSource, "manual">) {
    const steps = done.filter(validStep);
    if (!isAbsolute(repoPath) || !steps.length) return;
    const repo = resolve(repoPath);
    this.transact(entries => {
      const previous = entries.get(repo);
      if (previous?.source === "manual") return false;
      const known = previous?.steps ?? [];
      const merged = uniqueSteps([...known, ...steps]);
      if (merged.length === known.length) return false;
      entries.set(repo, {
        notes: previous?.notes, steps: merged.slice(-maxSteps),
        source: previous?.source === "files" ? "files" : source,
        updatedAt: this.clock(),
      });
      return true;
    });
  }

  private read(): Map<string, Mainline> {
    const entries = new Map<string, Mainline>();
    let fd: number;
    try { fd = openSync(this.path, constants.O_RDONLY | safeOpen); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return entries;
      throw error;
    }
    let text: string;
    try {
      checkFile(fd, true);
      text = readFileSync(fd, "utf8");
    } finally { closeSync(fd); }
    let data: unknown;
    try { data = JSON.parse(text); } catch { return entries; }
    if (!data || typeof data !== "object" || Array.isArray(data)) return entries;
    for (const [repo, value] of Object.entries(data)) {
      if (!isAbsolute(repo) || !value || typeof value !== "object" || !Array.isArray(value.steps)
        || (value.source !== "files" && value.source !== "history" && value.source !== "manual")
        || typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) continue;
      entries.set(resolve(repo), {
        ...(validNotes(value.notes) && { notes: value.notes }),
        steps: uniqueSteps(value.steps.filter(validStep)).slice(-maxSteps),
        source: value.source,
        ...(value.map && validMap(value.map, value.steps) && { map: value.map }),
        updatedAt: value.updatedAt,
      });
    }
    return entries;
  }

  private transact(update: (entries: Map<string, Mainline>) => boolean) {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    // Production runs on macOS. Synchronous transactions also serialize callers in one process.
    const lock = process.platform === "darwin"
      ? openSync(this.path + ".lock", constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | darwinExclusiveLock, 0o600)
      : undefined;
    try {
      if (lock !== undefined) {
        checkFile(lock);
        fchmodSync(lock, 0o600);
      }
      const entries = this.read();
      if (update(entries)) this.write(entries);
    } finally {
      if (lock !== undefined) closeSync(lock);
    }
  }

  private write(entries: Map<string, Mainline>) {
    const temporary = join(dirname(this.path), `.${basename(this.path)}.${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify(Object.fromEntries(entries), null, 2) + "\n");
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(temporary, this.path);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* keep the original error */ }
      throw error;
    }
  }
}
