import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, fchmodSync, constants, fstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { SecretScrubber } from "./scrubber";
import { discoveryWindow, fingerprintId, phraseFingerprint, phraseSentences, phraseSimilarity, similarPhrase } from "./phrase-discovery";

export type FeedbackEvent = "adopted" | "edited" | "ignored";
const suggestionEvents = ["adopted", "dismissed", "ignored", "corrected"] as const;
type SuggestionEvent = typeof suggestionEvents[number];
export const isSuggestionEvent = (value: unknown): value is SuggestionEvent =>
  suggestionEvents.some(event => event === value);
export interface PromptIdentity { source: string; id: string }

interface HabitEvent extends PromptIdentity {
  repoPath: string;
  event: FeedbackEvent;
  text?: string;
  eventId?: string;
}

interface SuggestionFeedback {
  repoPath: string;
  event: SuggestionEvent;
  text: string;
  eventId?: string;
}

type Sample = { kind: "adopted" | "corrected"; text: string };
type Example = { text: string; occurredAt: number; sequence: number };

export interface PhraseSuggestion { id: string; name: string; text: string }

const schemaVersion = 4;
const sampleLimit = 20;
const halfLife = 30 * 24 * 60 * 60 * 1000;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const identityKey = ({ source, id }: PromptIdentity) => JSON.stringify([source, id]);

export class HabitStore {
  private db: Database;
  private inMemory: boolean;
  private readonly examples = new Map<string, Example[]>();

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
        if (version === schemaVersion) return;

        if (version < 3) this.migrateSamples(db);
        db.exec(`
          CREATE TABLE phrase_occurrences (
            repo_hash TEXT NOT NULL,
            occurred_at INTEGER NOT NULL,
            fingerprint BLOB NOT NULL,
            count INTEGER NOT NULL,
            PRIMARY KEY (repo_hash, occurred_at, fingerprint)
          ) WITHOUT ROWID;
          CREATE INDEX phrase_occurrences_age ON phrase_occurrences(occurred_at);
        `);
        const cutoff = this.clock() - discoveryWindow;
        for (const sample of db.query<{ repo_hash: string; occurred_at: number; text: string }, [number]>(`
          SELECT repo_hash, occurred_at, text FROM suggestion_samples WHERE occurred_at >= ?
        `).iterate(cutoff)) {
          this.recordPhraseOccurrences(db, sample.repo_hash, sample.occurred_at, sample.text);
        }
        db.exec(`PRAGMA user_version = ${schemaVersion};`);
      }).immediate();
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private migrateSamples(db: Database) {
    const previous = db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'habit_events'").get();
    if (previous) db.exec("ALTER TABLE habit_events RENAME TO habit_events_previous");
    db.exec(`
      CREATE TABLE habit_events (
        sequence INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        prompt_id TEXT NOT NULL,
        repo_hash TEXT NOT NULL,
        event TEXT NOT NULL CHECK (event IN ('adopted', 'edited', 'ignored', 'dismissed')),
        occurred_at INTEGER NOT NULL,
        example_text TEXT,
        event_id TEXT UNIQUE
      );
    `);
    if (previous) db.exec(`
      INSERT INTO habit_events(sequence, source, prompt_id, repo_hash, event, occurred_at, event_id)
      SELECT sequence, source, prompt_id, repo_hash, event, occurred_at, event_id FROM habit_events_previous;
      DROP TABLE habit_events_previous;
    `);
    db.exec(`
      CREATE INDEX habits_prompt ON habit_events(source, prompt_id, event);
      CREATE INDEX habits_repo ON habit_events(repo_hash, event, occurred_at DESC, sequence DESC);
      CREATE TABLE suggestion_samples (
        repo_hash TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('adopted', 'corrected')),
        text TEXT NOT NULL,
        occurred_at INTEGER NOT NULL
      );
      CREATE INDEX suggestion_samples_repo ON suggestion_samples(repo_hash, occurred_at DESC);
    `);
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

  private insertEvent(db: Database, source: string, id: string, repoHash: string,
                      event: FeedbackEvent | "dismissed", occurredAt: number, eventId?: string) {
    return db.query(`
      INSERT INTO habit_events(source, prompt_id, repo_hash, event, occurred_at, event_id)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(event_id) DO NOTHING
    `).run(source, id, repoHash, event, occurredAt, eventId ?? null);
  }

  record({ source, id, repoPath, event, text, eventId }: HabitEvent) {
    const repoHash = sha256(repoPath);
    const occurredAt = this.clock();
    const result = this.withDatabase(db => this.insertEvent(db, source, id, repoHash, event, occurredAt, eventId));
    if (result.changes && event === "adopted" && text?.trim()) {
      const clean = this.scrubber.scrub(text).slice(0, 1024);
      const example = { text: clean, occurredAt, sequence: Number(result.lastInsertRowid) };
      this.examples.set(repoHash, [example, ...(this.examples.get(repoHash) ?? [])].slice(0, 3));
    }
  }

  recordSuggestion({ repoPath, event, text, eventId }: SuggestionFeedback) {
    const repoHash = sha256(repoPath);
    const id = sha256(text).slice(0, 16);
    const occurredAt = this.clock();
    const clean = event === "adopted" || event === "corrected" ? this.scrubber.scrub(text) : "";
    const sample = event === "adopted" ? clean : Array.from(clean.trim()).slice(0, 300).join("");
    this.withDatabase(db => db.transaction(() => {
      const result = this.insertEvent(db, "brief", id, repoHash, event === "corrected" ? "edited" : event, occurredAt, eventId);
      if (!result.changes || !sample.trim()) return;
      // Reuse the event sequence to break ties with library examples in the same millisecond.
      db.query("INSERT INTO suggestion_samples(rowid, repo_hash, kind, text, occurred_at) VALUES (?, ?, ?, ?, ?)")
        .run(result.lastInsertRowid, repoHash, event, sample, occurredAt);
      db.query(`
        DELETE FROM suggestion_samples WHERE rowid IN (
          SELECT rowid FROM suggestion_samples WHERE repo_hash = ?
          ORDER BY occurred_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `).run(repoHash, sampleLimit);
      db.query("DELETE FROM phrase_occurrences WHERE occurred_at < ?").run(occurredAt - discoveryWindow);
      this.recordPhraseOccurrences(db, repoHash, occurredAt, Array.from(sample).slice(0, 300).join(""));
    }).immediate());
  }

  private recordPhraseOccurrences(db: Database, repoHash: string, occurredAt: number, text: string) {
    const fingerprints: string[] = [];
    for (const sentence of phraseSentences(text)) {
      const fingerprint = phraseFingerprint(sentence);
      if (fingerprint && !fingerprints.some(existing => similarPhrase(existing, fingerprint))) {
        fingerprints.push(fingerprint);
      }
    }
    const insert = db.query(`
      INSERT INTO phrase_occurrences(repo_hash, occurred_at, fingerprint, count) VALUES (?, ?, ?, 1)
      ON CONFLICT(repo_hash, occurred_at, fingerprint) DO UPDATE SET count = count + 1
    `);
    for (const fingerprint of fingerprints) insert.run(repoHash, occurredAt, Buffer.from(fingerprint, "hex"));
  }

  phraseSuggestions(repo: string, saved: string[]): PhraseSuggestion[] {
    const repoHash = sha256(repo);
    const cutoff = this.clock() - discoveryWindow;
    return this.withDatabase(db => {
      const samples = db.query<{ text: string }, [string, number]>(`
        SELECT substr(text, 1, 300) AS text FROM suggestion_samples WHERE repo_hash = ? AND occurred_at >= ?
        ORDER BY occurred_at DESC, rowid DESC
      `).all(repoHash, cutoff);
      const clusters: { fingerprint: string; text: string; count: number }[] = [];
      for (const sample of samples) {
        for (const text of phraseSentences(sample.text)) {
          const fingerprint = phraseFingerprint(text);
          if (fingerprint && !clusters.some(cluster => similarPhrase(cluster.fingerprint, fingerprint))) {
            clusters.push({ fingerprint, text, count: 0 });
          }
        }
      }
      if (!clusters.length) return [];
      const history = db.query<{ fingerprint: Uint8Array; count: number }, [string, number]>(`
        SELECT fingerprint, SUM(count) AS count FROM phrase_occurrences
        WHERE repo_hash = ? AND occurred_at >= ? GROUP BY fingerprint
      `);
      for (const row of history.iterate(repoHash, cutoff)) {
        const fingerprint = Buffer.from(row.fingerprint).toString("hex");
        let best: typeof clusters[number] | undefined;
        let similarity = 0;
        for (const cluster of clusters) {
          const score = phraseSimilarity(cluster.fingerprint, fingerprint);
          if (score > similarity) { best = cluster; similarity = score; }
          if (score === 1) break;
        }
        if (best && similarity >= 0.6) best.count += row.count;
      }
      const dismissed = db.query<{ prompt_id: string; count: number }, [string]>(`
        SELECT prompt_id, COUNT(*) AS count FROM habit_events
        WHERE repo_hash = ? AND source = 'phrase-suggestion' AND event = 'ignored'
        GROUP BY prompt_id
      `).all(repoHash);
      return clusters.filter(({ fingerprint, count }) => count >= 3 &&
        !saved.some(existing => similarPhrase(existing, fingerprint)) &&
        dismissed.reduce((total, entry) => similarPhrase(entry.prompt_id, fingerprint) ? total + entry.count : total, 0) < 2)
        .sort((a, b) => b.count - a.count).slice(0, 3)
        .map(({ text, fingerprint }) => ({
          id: fingerprintId(fingerprint),
          name: Array.from(text.replace(/[。！？.!?]+$/u, "").replace(/\s+/gu, " ").trim() || text).slice(0, 16).join("").trimEnd(),
          text,
        }));
    });
  }

  dismissPhraseSuggestion(repo: string, text: string) {
    this.withDatabase(db =>
      this.insertEvent(db, "phrase-suggestion", phraseFingerprint(text), sha256(repo), "ignored", this.clock()));
  }

  briefSamples(repo: string, limit: number): Sample[] {
    return this.withDatabase(db => db.query<Sample, [string, number]>(`
      SELECT kind, substr(text, 1, 300) AS text FROM suggestion_samples WHERE repo_hash = ?
      ORDER BY kind = 'corrected' DESC, occurred_at DESC, rowid DESC LIMIT ?
    `).all(sha256(repo), Math.max(0, limit)));
  }

  clear() {
    const clear = (db: Database) => db.transaction(() => {
      db.exec("DELETE FROM phrase_occurrences; DELETE FROM suggestion_samples; DELETE FROM habit_events");
    }).immediate();
    if (this.inMemory && this.path !== ":memory:") {
      const persistent = this.open(this.path);
      try { clear(persistent); }
      finally { persistent.close(); }
    }
    clear(this.db);
    this.examples.clear();
  }

  recentExamples(repo: string): string[] {
    const repoHash = sha256(repo);
    const adopted = this.withDatabase(db => db.query<Example, [string]>(`
      SELECT substr(text, 1, 300) AS text, occurred_at AS occurredAt, rowid AS sequence FROM suggestion_samples
      WHERE repo_hash = ? AND kind = 'adopted' ORDER BY occurred_at DESC, rowid DESC LIMIT 3
    `).all(repoHash));
    return [...adopted, ...(this.examples.get(repoHash) ?? [])]
      .sort((a, b) => b.occurredAt - a.occurredAt || b.sequence - a.sequence)
      .slice(0, 3).map(example => example.text);
  }

  scores(prompts: PromptIdentity[], repo: string): Map<string, number> {
    const now = this.clock();
    const hash = sha256(repo);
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
