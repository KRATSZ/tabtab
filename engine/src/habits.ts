import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, fchmodSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { SecretScrubber } from "./scrubber";

export type FeedbackEvent = "adopted" | "edited" | "ignored";
export interface PromptIdentity { source: string; id: string }

interface HabitEvent extends PromptIdentity {
  repoPath: string;
  event: FeedbackEvent;
  text?: string;
  eventId?: string;
}

const schemaVersion = 2;
const halfLife = 30 * 24 * 60 * 60 * 1000;
const hashRepo = (repo: string) => createHash("sha256").update(repo).digest("hex");
const identityKey = ({ source, id }: PromptIdentity) => JSON.stringify([source, id]);

export class HabitStore {
  private db: Database;
  private inMemory: boolean;
  private readonly examples = new Map<string, string[]>();

  constructor(private readonly path: string, private readonly clock = Date.now, private readonly scrubber = new SecretScrubber()) {
    this.inMemory = path === ":memory:";
    try { this.db = this.open(path); }
    catch { this.db = this.open(":memory:"); this.inMemory = true; }
  }

  private open(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const file = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
      try {
        const stat = fstatSync(file);
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) {
          throw new Error("Unsafe habits database path");
        }
        fchmodSync(file, 0o600);
      } finally { closeSync(file); }
    }
    const db = new Database(path, { strict: true });
    try {
      db.exec("PRAGMA busy_timeout = 25; PRAGMA secure_delete = ON");
      db.transaction(() => {
        const { user_version: version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
        if (version > schemaVersion) throw new Error("Unsupported habits schema");
        if (version === 0) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS habit_events (
              sequence INTEGER PRIMARY KEY,
              source TEXT NOT NULL,
              prompt_id TEXT NOT NULL,
              repo_hash TEXT NOT NULL,
              event TEXT NOT NULL CHECK (event IN ('adopted', 'edited', 'ignored')),
              occurred_at INTEGER NOT NULL,
              example_text TEXT,
              event_id TEXT UNIQUE
            );
            CREATE INDEX IF NOT EXISTS habits_prompt ON habit_events(source, prompt_id, event);
            CREATE INDEX IF NOT EXISTS habits_repo ON habit_events(repo_hash, event, occurred_at DESC, sequence DESC);
          `);
        } else if (version === 1) {
          db.exec("UPDATE habit_events SET example_text = NULL WHERE example_text IS NOT NULL");
        }
        if (version < schemaVersion) db.exec("PRAGMA user_version = " + schemaVersion);
      }).immediate();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  private withDatabase<T>(operation: (db: Database) => T): T {
    try { return operation(this.db); }
    catch (error) {
      if (this.inMemory) throw error;
      const memory = this.open(":memory:");
      this.db.close();
      this.db = memory;
      this.inMemory = true;
      return operation(memory);
    }
  }

  record({ source, id, repoPath, event, text, eventId }: HabitEvent) {
    const repoHash = hashRepo(repoPath);
    const result = this.withDatabase(db => db.query(`
      INSERT INTO habit_events(source, prompt_id, repo_hash, event, occurred_at, event_id)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING
    `).run(source, id, repoHash, event, this.clock(), eventId ?? null));
    if (result.changes && event === "adopted" && text?.trim()) {
      const clean = this.scrubber.scrub(text).slice(0, 1024);
      this.examples.set(repoHash, [clean, ...(this.examples.get(repoHash) ?? [])].slice(0, 3));
    }
  }

  clear() {
    if (this.inMemory && this.path !== ":memory:") {
      const persistent = this.open(this.path);
      try { persistent.exec("DELETE FROM habit_events"); }
      finally { persistent.close(); }
    }
    this.db.exec("DELETE FROM habit_events");
    this.examples.clear();
  }

  recentExamples(repo: string): string[] {
    return this.examples.get(hashRepo(repo)) ?? [];
  }

  scores(prompts: PromptIdentity[], repo: string): Map<string, number> {
    const now = this.clock();
    const hash = hashRepo(repo);
    return this.withDatabase(db => {
      const events = db.query<{ event: FeedbackEvent; occurred_at: number; repo_hash: string }, [string, string]>(`
        SELECT event, occurred_at, repo_hash FROM habit_events
        WHERE source = ? AND prompt_id = ? AND event IN ('adopted', 'ignored')
      `);
      return new Map(prompts.map(prompt => {
        let adopted = 0;
        let ignored = 0;
        for (const row of events.iterate(prompt.source, prompt.id)) {
          const weight = 2 ** (-Math.max(0, now - row.occurred_at) / halfLife) * (row.repo_hash === hash ? 2 : 1);
          if (row.event === "adopted") adopted += weight;
          else ignored += weight;
        }
        // Score = (A - I) / (1 + A + I), with A and I the weighted adopted and ignored totals.
        // Each event halves in weight every 30 days, and events in this repo count twice.
        // The unit prior shrinks sparse evidence toward zero. Edits do not count as another vote.
        return [identityKey(prompt), (adopted - ignored) / (1 + adopted + ignored)];
      }));
    });
  }

  static scoreFor(scores: Map<string, number>, prompt: PromptIdentity) {
    return scores.get(identityKey(prompt)) ?? 0;
  }
}
