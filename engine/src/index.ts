import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter, readPart } from "./adapters";
import { Precompute, type CloudConfig } from "./precompute";
import { Completion } from "./completion";
import { router, serve } from "./rpc";
import { HabitStore } from "./habits";
import { SecretScrubber } from "./scrubber";
import { PromptLibrary } from "./library";

const home = homedir();
const support = join(home, "Library/Application Support/PromptTab");
let config: CloudConfig = {};
try { config = JSON.parse(await readPart(join(support, "config.json"), 64 * 1024)); } catch { /* No valid config. */ }
const cloud: CloudConfig = {};
for (const key of ["BASE_URL", "API_KEY", "MODEL", "COMPLETION_MODEL"] as const) {
  const value = process.env[key] ?? config?.[key];
  if (typeof value === "string" && value.trim()) cloud[key] = value.trim();
}
const scrubber = new SecretScrubber(cloud.API_KEY);
const compute = new Precompute([
  new GitAdapter(scrubber), new ClaudeCodeAdapter(home, 8, scrubber), new CodexAdapter(home, 8, scrubber), new ProgressAdapter(scrubber),
], cloud);
let habits: HabitStore | undefined;
let library: PromptLibrary | undefined;
try {
  habits = new HabitStore(join(support, "habits.sqlite"), Date.now, scrubber);
  library = new PromptLibrary(home, habits);
  const server = await serve(join(support, "engine.sock"), router(compute, new Completion(cloud), { habits, library }));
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
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
  if (process.argv.includes("--parent-stdin")) {
    process.stdin.once("end", stop);
    process.stdin.once("error", stop);
    process.stdin.resume();
  }
} catch {
  compute.close();
  library?.close();
  habits?.close();
  console.error("Prompt Tab engine could not start.");
  process.exitCode = 1;
}
