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
  adoptionId?: string;
  editedTimes?: number;
}

type Sample = { kind: "adopted" | "corrected"; text: string };
type Example = { text: string; occurredAt: number; sequence: number };

export interface PhraseSuggestion { id: string; name: string; text: string; count: number; similarity: number }

const schemaVersion = 5;
const sampleLimit = 20;
const day = 86_400_000;
const halfLife = 30 * day;
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const suggestionId = (text: string) => sha256(text).slice(0, 16);
const identityKey = ({ source, id }: PromptIdentity) => JSON.stringify([source, id]);

export function correctionSimilarity(adopted: string, corrected: string) {
  const left = [...adopted.normalize("NFC").trim()].slice(0, 4000);
  const right = [...corrected.normalize("NFC").trim()].slice(0, 4000);
  const length = Math.max(left.length, right.length);
  if (!length) return 1;
  let start = 0;
  while (start < Math.min(left.length, right.length) && left[start] === right[start]) start++;
  let end = 0;
  while (end < Math.min(left.length, right.length) - start && left[left.length - end - 1] === right[right.length - end - 1]) end++;
  const a = left.slice(start, left.length - end);
  const b = right.slice(start, right.length - end);
  let prior = Array.from({ length: b.length + 1 }, (_, i) => i);
  let row = prior.slice();
  for (let i = 0; i < a.length; i++) {
    row[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      row[j + 1] = Math.min(prior[j + 1] + 1, row[j] + 1, prior[j] + Number(a[i] !== b[j]));
    }
    [prior, row] = [row, prior];
  }
  return (length - prior[b.length]) / length;
}

export function adoptionWeight(similarity: number | null): number {
  if (similarity === null) return 1;
  if (similarity > 0.85) return 1.5;
  return similarity >= 0.6 ? 0.8 : 0.5;
}

export function dismissalWeight(age: number): number {
  return 2 ** -Math.floor(Math.max(0, age - discoveryWindow) / (10 * day));
}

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
        if (version < 4) {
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
        }
        db.exec(`
          CREATE TABLE sample_feedback (
            adoption_sequence INTEGER PRIMARY KEY,
            repo_hash TEXT NOT NULL,
            adopted_at INTEGER NOT NULL,
            corrected_at INTEGER,
            edited_times INTEGER NOT NULL DEFAULT 0,
            last_edit_days_ago INTEGER,
            similarity REAL
          );
          CREATE INDEX sample_feedback_repo ON sample_feedback(repo_hash, corrected_at);
          CREATE INDEX habits_phrase_dismissals ON habit_events(repo_hash, occurred_at)
          WHERE source = 'phrase-suggestion' AND event = 'ignored';
        `);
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

  recordSuggestion({ repoPath, event, text, eventId, adoptionId, editedTimes }: SuggestionFeedback) {
    const repoHash = sha256(repoPath);
    const id = suggestionId(text);
    const occurredAt = this.clock();
    const clean = event === "adopted" || event === "corrected" ? this.scrubber.scrub(text) : "";
    const sample = event === "adopted" ? clean : Array.from(clean.trim()).slice(0, 300).join("");
    this.withDatabase(db => db.transaction(() => {
      const result = this.insertEvent(db, "brief", id, repoHash, event === "corrected" ? "edited" : event, occurredAt, eventId);
      if (!result.changes || !sample.trim()) return;
      // Reuse the event sequence to break ties with library examples in the same millisecond.
      db.query("INSERT INTO suggestion_samples(rowid, repo_hash, kind, text, occurred_at) VALUES (?, ?, ?, ?, ?)")
        .run(result.lastInsertRowid, repoHash, event, sample, occurredAt);
      if (event === "adopted") {
        db.query("INSERT INTO sample_feedback(adoption_sequence, repo_hash, adopted_at) VALUES (?, ?, ?)")
          .run(result.lastInsertRowid, repoHash, occurredAt);
      } else if (adoptionId) {
        const adoption = db.query<{ rowid: number; text: string; occurred_at: number }, [string, string]>(`
          SELECT s.rowid, s.text, s.occurred_at FROM habit_events e JOIN suggestion_samples s ON s.rowid = e.sequence
          WHERE e.event_id = ? AND e.repo_hash = ? AND s.kind = 'adopted'
        `).get(adoptionId, repoHash);
        if (adoption) {
          const firstCorrection = db.query("SELECT 1 FROM sample_feedback WHERE adoption_sequence = ? AND corrected_at IS NOT NULL")
            .get(adoption.rowid) === null;
          if (firstCorrection) {
            this.adjustPhraseOccurrences(db, repoHash, adoption.occurred_at, Array.from(adoption.text).slice(0, 300).join(""), -1);
          }
          db.query(`
          INSERT INTO sample_feedback(adoption_sequence, repo_hash, adopted_at, corrected_at, edited_times, last_edit_days_ago, similarity)
          VALUES (?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT(adoption_sequence) DO UPDATE SET corrected_at = excluded.corrected_at,
            edited_times = sample_feedback.edited_times + excluded.edited_times, last_edit_days_ago = 0,
            similarity = excluded.similarity
        `).run(adoption.rowid, repoHash, adoption.occurred_at, occurredAt,
            Math.max(1, editedTimes ?? 1), correctionSimilarity(adoption.text, clean));
        }
      }
      db.query(`
        DELETE FROM suggestion_samples WHERE rowid IN (
          SELECT rowid FROM suggestion_samples WHERE repo_hash = ?
          ORDER BY occurred_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )
      `).run(repoHash, sampleLimit);
      db.query("DELETE FROM phrase_occurrences WHERE occurred_at < ?").run(occurredAt - discoveryWindow);
      const fingerprints = this.adjustPhraseOccurrences(db, repoHash, occurredAt, Array.from(sample).slice(0, 300).join(""), 1);
      this.resetExpiredDismissals(db, repoHash, occurredAt, fingerprints);
      db.query(`
        UPDATE sample_feedback SET last_edit_days_ago = MAX(0, CAST((? - corrected_at) / ? AS INTEGER))
        WHERE repo_hash = ? AND corrected_at IS NOT NULL
          AND last_edit_days_ago != MAX(0, CAST((? - corrected_at) / ? AS INTEGER))
      `).run(occurredAt, day, repoHash, occurredAt, day);
    }).immediate());
  }

  private recordPhraseOccurrences(db: Database, repoHash: string, occurredAt: number, text: string) {
    this.adjustPhraseOccurrences(db, repoHash, occurredAt, text, 1);
  }

  private adjustPhraseOccurrences(db: Database, repoHash: string, occurredAt: number, text: string, delta: 1 | -1) {
    const fingerprints: string[] = [];
    for (const sentence of phraseSentences(text)) {
      const fingerprint = phraseFingerprint(sentence);
      if (fingerprint && !fingerprints.some(existing => similarPhrase(existing, fingerprint))) {
        fingerprints.push(fingerprint);
      }
    }
    const insert = db.query(`
      INSERT INTO phrase_occurrences(repo_hash, occurred_at, fingerprint, count) VALUES (?, ?, ?, ?)
      ON CONFLICT(repo_hash, occurred_at, fingerprint) DO UPDATE SET count = count + excluded.count
    `);
    for (const fingerprint of fingerprints) insert.run(repoHash, occurredAt, Buffer.from(fingerprint, "hex"), delta);
    if (delta < 0) db.query("DELETE FROM phrase_occurrences WHERE repo_hash = ? AND occurred_at = ? AND count <= 0")
      .run(repoHash, occurredAt);
    return fingerprints;
  }

  private resetExpiredDismissals(db: Database, repoHash: string, occurredAt: number, fingerprints: string[]) {
    if (!fingerprints.length) return;
    const expired = db.query<{ sequence: number; prompt_id: string }, [string, number]>(`
      SELECT sequence, prompt_id FROM habit_events WHERE repo_hash = ?
      AND source = 'phrase-suggestion' AND event = 'ignored' AND occurred_at <= ?
    `).all(repoHash, occurredAt - discoveryWindow - 10 * day);
    const remove = db.query("DELETE FROM habit_events WHERE sequence = ?");
    for (const entry of expired) {
      if (fingerprints.some(fingerprint => similarPhrase(entry.prompt_id, fingerprint))) remove.run(entry.sequence);
    }
  }

  phraseSuggestions(repo: string, saved: string[]): PhraseSuggestion[] {
    const repoHash = sha256(repo);
    const now = this.clock();
    const cutoff = now - discoveryWindow;
    return this.withDatabase(db => {
      const samples = db.query<{ text: string }, [string, number]>(`
        SELECT substr(text, 1, 300) AS text FROM suggestion_samples WHERE repo_hash = ? AND occurred_at >= ?
        ORDER BY occurred_at DESC, rowid DESC
      `).all(repoHash, cutoff);
      const clusters: { fingerprint: string; text: string; count: number; similarityTotal: number }[] = [];
      for (const sample of samples) {
        for (const text of phraseSentences(sample.text)) {
          const fingerprint = phraseFingerprint(text);
          if (fingerprint && !clusters.some(cluster => similarPhrase(cluster.fingerprint, fingerprint))) {
            clusters.push({ fingerprint, text, count: 0, similarityTotal: 0 });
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
        if (best && similarity >= 0.6) {
          best.count += row.count;
          best.similarityTotal += similarity * row.count;
        }
      }
      const dismissed = db.query<{ prompt_id: string; occurred_at: number }, [string]>(`
        SELECT prompt_id, occurred_at FROM habit_events
        WHERE repo_hash = ? AND source = 'phrase-suggestion' AND event = 'ignored'
      `).all(repoHash);
      return clusters.filter(({ fingerprint, count }) => count >= 2 &&
        !saved.some(existing => similarPhrase(existing, fingerprint)) &&
        dismissed.reduce((total, entry) => similarPhrase(entry.prompt_id, fingerprint)
          ? total + dismissalWeight(now - entry.occurred_at) : total, 0) < 2)
        .sort((a, b) => b.count - a.count).slice(0, 3)
        .map(({ text, fingerprint, count, similarityTotal }) => ({
          id: fingerprintId(fingerprint),
          name: Array.from(text.replace(/[。！？.!?]+$/u, "").replace(/\s+/gu, " ").trim() || text).slice(0, 16).join("").trimEnd(),
          text, count, similarity: Math.max(0, Math.min(1, (similarityTotal - 1) / (count - 1))),
        }));
    });
  }

  dismissPhraseSuggestion(repo: string, text: string) {
    this.withDatabase(db =>
      this.insertEvent(db, "phrase-suggestion", phraseFingerprint(text), sha256(repo), "ignored", this.clock()));
  }

  briefDismissals(repo: string): ReadonlyMap<string, number> {
    const now = this.clock();
    return this.withDatabase(db => {
      const rows = db.query<{ prompt_id: string; occurred_at: number }, [string, number]>(`
        SELECT prompt_id, occurred_at FROM habit_events
        WHERE repo_hash = ? AND source = 'brief' AND event = 'dismissed' AND occurred_at >= ?
      `).all(sha256(repo), now - 30 * day);
      const weights = new Map<string, number>();
      for (const { prompt_id, occurred_at } of rows) {
        weights.set(prompt_id, (weights.get(prompt_id) ?? 0) + dismissalWeight(now - occurred_at));
      }
      return weights;
    });
  }

  static briefDismissal(weights: ReadonlyMap<string, number>, text: string) {
    return weights.get(suggestionId(text)) ?? 0;
  }

  briefSamples(repo: string, limit: number): Sample[] {
    const now = this.clock();
    return this.withDatabase(db => db.query<Sample & { similarity: number | null; occurred_at: number }, [string]>(`
      SELECT s.kind, substr(s.text, 1, 300) AS text, s.occurred_at, f.similarity
      FROM suggestion_samples s LEFT JOIN sample_feedback f ON f.adoption_sequence = s.rowid
      WHERE s.repo_hash = ? ORDER BY s.occurred_at DESC, s.rowid DESC
    `).all(sha256(repo)).sort((a, b) => Number(b.kind === "corrected") - Number(a.kind === "corrected")
      || adoptionWeight(b.similarity) * 2 ** ((b.occurred_at - now) / halfLife)
      - adoptionWeight(a.similarity) * 2 ** ((a.occurred_at - now) / halfLife))
      .slice(0, Math.max(0, limit)).map(({ kind, text }) => ({ kind, text })));
  }

  clear() {
    const clear = (db: Database) => db.transaction(() => {
      db.exec("DELETE FROM sample_feedback; DELETE FROM phrase_occurrences; DELETE FROM suggestion_samples; DELETE FROM habit_events");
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
      const events = db.query<{ event: FeedbackEvent; occurred_at: number; repo_hash: string; similarity: number | null }, [string, string]>(`
        SELECT e.event, e.occurred_at, e.repo_hash, f.similarity FROM habit_events e
        LEFT JOIN sample_feedback f ON f.adoption_sequence = e.sequence
        WHERE e.source = ? AND e.prompt_id = ? AND e.event IN ('adopted', 'ignored')
      `);
      return new Map(prompts.map(prompt => {
        let adopted = 0;
        let ignored = 0;
        for (const row of events.iterate(prompt.source, prompt.id)) {
          const weight = 2 ** (-Math.max(0, now - row.occurred_at) / halfLife) * (row.repo_hash === hash ? 2 : 1);
          if (row.event === "adopted") adopted += weight * adoptionWeight(row.similarity);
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
