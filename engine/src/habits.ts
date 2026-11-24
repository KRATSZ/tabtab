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

const schemaVersion = 1;
const halfLife = 30 * 24 * 60 * 60 * 1000;
const hashRepo = (repo: string) => createHash("sha256").update(repo).digest("hex");
const identityKey = ({ source, id }: PromptIdentity) => JSON.stringify([source, id]);

export class HabitStore {
  private readonly db: Database;
  private readonly scrubber = new SecretScrubber();

  constructor(path: string, private readonly clock = Date.now) {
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
    this.db = new Database(path, { strict: true });
    try {
      this.db.exec("PRAGMA busy_timeout = 1000");
      this.db.transaction(() => {
        const { user_version: version } = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()!;
        if (version > schemaVersion) throw new Error("Unsupported habits schema");
        if (version === 0) {
          this.db.exec(`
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
            PRAGMA user_version = 1;
          `);
        }
      }).immediate();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  record({ source, id, repoPath, event, text, eventId }: HabitEvent) {
    const clean = event !== "ignored" && text !== undefined ? this.scrubber.scrub(text).slice(0, 1024) : null;
    this.db.query(`
      INSERT INTO habit_events(source, prompt_id, repo_hash, event, occurred_at, example_text, event_id)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING
    `).run(source, id, hashRepo(repoPath), event, this.clock(), clean, eventId ?? null);
  }

  recentExamples(repo: string): string[] {
    return this.db.query<{ example_text: string }, [string]>(`
      SELECT example_text FROM habit_events
      WHERE repo_hash = ? AND event = 'adopted' AND trim(example_text) <> ''
      ORDER BY occurred_at DESC, sequence DESC LIMIT 3
    `).all(hashRepo(repo)).map(row => this.scrubber.scrub(row.example_text));
  }

  scores(prompts: PromptIdentity[], repo: string): Map<string, number> {
    const now = this.clock();
    const hash = hashRepo(repo);
    const events = this.db.query<{ event: FeedbackEvent; occurred_at: number; repo_hash: string }, [string, string]>(`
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
  }

  static scoreFor(scores: Map<string, number>, prompt: PromptIdentity) {
    return scores.get(identityKey(prompt)) ?? 0;
  }
}
