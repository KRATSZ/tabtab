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

const home = homedir();
const support = join(home, "Library/Application Support/PromptTab");
const config = parseObject(await readPart(join(support, "config.json"), 64 * 1024));
const { cloud, configurationIssue, cloudEnabled } = cloudConfig(config, process.env);
const scrubber = new SecretScrubber(cloud.API_KEY);
const mainlines = new MainlineStore(join(support, "mainlines.json"));
const bundleIDs = config?.desktopBundleIDs;
const allowlist = Array.isArray(bundleIDs) && bundleIDs.every(id => typeof id === "string") ? bundleIDs : undefined;
const desktopEnabled = (...bundles: string[]) => !allowlist || bundles.some(bundle => allowlist.includes(bundle));
const compute = new Precompute([
  new RoadmapAdapter(scrubber), new GitAdapter(scrubber), new ClaudeCodeAdapter(home, 8, scrubber), new CodexAdapter(home, 8, scrubber),
  ...(desktopEnabled("com.exafunction.windsurf", "com.codeium.windsurf") ? [new DevinAdapter(home, 8, scrubber)] : []),
  ...(desktopEnabled("com.deepseek.dsh", "ai.deepseek.harness") ? [new DeepSeekHarnessAdapter(home, 8, scrubber)] : []),
  new ProgressAdapter(scrubber),
], cloud, undefined, undefined, undefined, undefined, mainlines);
let habits: HabitStore | undefined;
let library: PromptLibrary | undefined;

try {
  habits = new HabitStore(join(support, "habits.sqlite"), Date.now, scrubber);
  library = new PromptLibrary(home, habits);
  const socket = process.env.PROMPT_TAB_APP_SOCKET === "1" ? "app.sock" : "engine.sock";
  const server = await serve(join(support, socket), router(compute, new Completion(cloud), {
    habits, library, mainlines, configurationIssue, cloudEnabled,
  }));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    compute.close();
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
  compute.close();
  library?.close();
  habits?.close();
  console.error("Prompt Tab engine could not start.");
  process.exitCode = 1;
}
