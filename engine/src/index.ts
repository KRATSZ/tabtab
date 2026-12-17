import { homedir } from "node:os";
import { join } from "node:path";
import { cloudConfig } from "./config";
import { CardService } from "./precompute";
import { router, serve } from "./rpc";
import { parseObject, readBytes, withRegularFile } from "./session-files";

const home = process.env.PROMPT_TAB_HOME || homedir();
const support = join(home, "Library/Application Support/PromptTab");
const config = await withRegularFile(join(support, "config.json"), async (file, info) => {
  if (info.size <= 64 * 1024) return parseObject((await readBytes(file, info.size)).toString("utf8"));
}).catch(() => undefined);
const { cloud, configurationIssue, cloudEnabled } = cloudConfig(config, process.env);

try {
  const socket = process.env.PROMPT_TAB_APP_SOCKET === "1" ? "app.sock" : "engine.sock";
  const server = await serve(join(support, socket), router(new CardService(home, cloud), { configurationIssue, cloudEnabled }));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
  if (process.argv.includes("--parent-stdin")) {
    process.stdin.once("end", stop).once("error", stop).resume();
  }
} catch {
  console.error("Prompt Tab engine could not start.");
  process.exitCode = 1;
}
