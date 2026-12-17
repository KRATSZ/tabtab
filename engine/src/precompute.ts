import { CodexAdapter } from "./adapters";
import { chatCompletionsURL, type CloudConfig } from "./config";
import { degradedCard, generateCard } from "./session-card";
import { DeepSeekHarnessAdapter } from "./desktop-sessions";
import { readSessionNote } from "./session-notes";
import { unmatched, type CardSessionQuery } from "./card-session";

export class CardService {
  private readonly codex: CodexAdapter;
  private readonly harness: DeepSeekHarnessAdapter;

  constructor(readonly home: string, private readonly cloud: CloudConfig = {}, private readonly fetcher = fetch) {
    this.codex = new CodexAdapter(home);
    this.harness = new DeepSeekHarnessAdapter(home);
  }

  private async cardSession(repo: string, appBundle: string, query: CardSessionQuery, signal: AbortSignal) {
    if (signal.aborted) return unmatched;
    switch (appBundle) {
      case "com.deepseek.dsh": return this.harness.resolveDshSession(repo, query, signal, true);
      case "com.openai.codex": return this.codex.resolveCodexSession(repo, query, signal, true);
      default: return unmatched;
    }
  }

  async readCard(repo: string, appBundle: string, query: CardSessionQuery & { force?: boolean }, client: AbortSignal) {
    const source = await this.cardSession(repo, appBundle, query, client);
    if (source.status === "unmatched" || client.aborted) {
      return { status: "unmatched", sessionId: null, sessionTitle: null, card: null, note: "" };
    }

    const sessionId = source.sessionId ?? null;
    const sessionTitle = source.sessionTitle ?? null;
    const note = sessionId ? (await readSessionNote(sessionId, this.home)).content : "";
    const identity = { sessionId, sessionTitle, note };
    if (source.status === "unstarted") return { status: "unstarted", ...identity, card: null };
    const endpoint = chatCompletionsURL(this.cloud.BASE_URL);
    const { API_KEY: key, MODEL: model } = this.cloud;
    if (!endpoint || !key || !model) {
      return { status: "unavailable", reason: "unconfigured", ...identity, card: null };
    }

    const failure = { status: "unavailable", reason: "failed", ...identity, card: degradedCard() };
    const deadline = new AbortController();
    const signal = AbortSignal.any([client, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), appBundle === "com.deepseek.dsh" ? 15_000 : 8_000);
    // Bound the RPC even if a provider ignores cancellation. Late replies cannot populate the cache.
    const cancelled = new Promise<typeof failure>(resolve => {
      if (signal.aborted) resolve(failure);
      else signal.addEventListener("abort", () => resolve(failure), { once: true });
    });
    const generate = async () => {
      const card = await generateCard(source, {
        note, force: query.force, access: { endpoint, key, model }, signal, fetcher: this.fetcher,
      });
      if (card.degraded) return failure;
      const { title, why, progress, remind } = card;
      return { status: "ready", ...identity, card: { title, why, progress, remind } };
    };
    try { return await Promise.race([generate(), cancelled]); }
    catch { return failure; }
    finally { clearTimeout(timer); }
  }
}
