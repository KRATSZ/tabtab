import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter, RoadmapAdapter, parseObject, readPart } from "./adapters";
import { DeepSeekHarnessAdapter, DevinAdapter } from "./desktop-sessions";
import { Precompute } from "./precompute";
import { cloudConfig } from "./config";
import { Completion } from "./completion";
import { router, serve } from "./rpc";
import { HabitStore } from "./habits";
import { SecretScrubber } from "./scrubber";
import { PromptLibrary } from "./library";
import { MainlineStore } from "./mainline";
import { PhraseStore } from "./phrases";

const home = homedir();
const support = join(home, "Library/Application Support/PromptTab");
const config = parseObject(await readPart(join(support, "config.json"), 64 * 1024));
const { cloud, configurationIssue, cloudEnabled } = cloudConfig(config, process.env);
const scrubber = new SecretScrubber(cloud.API_KEY);
const mainlines = new MainlineStore(join(support, "mainlines.json"));
const bundleIDs = config?.desktopBundleIDs;
const allowlist = Array.isArray(bundleIDs) && bundleIDs.every(id => typeof id === "string") ? bundleIDs : undefined;
const desktopEnabled = (...bundles: string[]) => !allowlist || bundles.some(bundle => allowlist.includes(bundle));
const adapters = [
  new RoadmapAdapter(scrubber), new GitAdapter(scrubber), new ClaudeCodeAdapter(home, 8, scrubber), new CodexAdapter(home, 8, scrubber),
  ...(desktopEnabled("com.exafunction.windsurf", "com.codeium.windsurf") ? [new DevinAdapter(home, 8, scrubber)] : []),
  ...(desktopEnabled("com.deepseek.dsh", "ai.deepseek.harness") ? [new DeepSeekHarnessAdapter(home, 8, scrubber)] : []),
  new ProgressAdapter(scrubber),
];
let compute: Precompute | undefined;
let habits: HabitStore | undefined;
let library: PromptLibrary | undefined;

try {
  habits = new HabitStore(join(support, "habits.sqlite"), Date.now, scrubber);
  const phrases = new PhraseStore(home, habits);
  try { phrases.initialize(); }
  catch { console.warn("Prompt Tab could not initialize common phrases."); }
  library = new PromptLibrary(home, habits);
  compute = new Precompute(adapters, cloud, undefined, undefined, undefined, undefined, mainlines, { habits, library, phrases });
  const socket = process.env.PROMPT_TAB_APP_SOCKET === "1" ? "app.sock" : "engine.sock";
  const server = await serve(join(support, socket), router(compute, new Completion(cloud), {
    habits, library, mainlines, phrases, configurationIssue, cloudEnabled,
  }));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    compute?.close();
    library?.close();
    await server.close().catch(() => {});
    habits?.close();
    process.exit(0);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  if (process.argv.includes("--parent-stdin")) {
    process.stdin.once("end", stop).once("error", stop).resume();
  }
} catch {
  compute?.close();
  library?.close();
  habits?.close();
  console.error("Prompt Tab engine could not start.");
  process.exitCode = 1;
}
