import { homedir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeAdapter, CodexAdapter, GitAdapter, ProgressAdapter, readPart } from "./adapters";
import { Precompute, type CloudConfig } from "./precompute";
import { Completion } from "./completion";
import { router, serve } from "./rpc";
import { HabitStore } from "./habits";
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
const compute = new Precompute([
  new GitAdapter(), new ClaudeCodeAdapter(home), new CodexAdapter(home), new ProgressAdapter(),
], cloud);
let habits: HabitStore | undefined;
let library: PromptLibrary | undefined;
try {
  habits = new HabitStore(join(support, "habits.sqlite"));
  library = new PromptLibrary(home, habits);
  const server = await serve(join(support, "engine.sock"), router(compute, new Completion(cloud), { habits, library }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, async () => {
    compute.close();
    library?.close();
    await server.close().catch(() => {});
    habits?.close();
    process.exit(0);
  });
} catch (error) {
  compute.close();
  library?.close();
  habits?.close();
  console.error("Prompt Tab engine could not start:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
}
