/**
 * Independent portfolio advisor replay.
 *
 * Run with one command. The parent creates a private temporary HOME, starts a
 * verifier child that proves the root is new and empty, then starts the worker
 * that builds synthetic Codex/Harness stores. The parent owns cleanup.
 */
import { homedir, tmpdir } from "node:os";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

const mode = process.env.TABTAB_E2E_MODE ?? "parent";
const configuredRoot = process.env.TABTAB_E2E_HOME ?? "";
const scriptPath = import.meta.path;

async function spawnVerifier(root: string) {
  const child = Bun.spawn([process.execPath, "--no-env-file", scriptPath], {
    env: { HOME: root, TMPDIR: process.env.TMPDIR ?? tmpdir(), TABTAB_E2E_HOME: root,
      TABTAB_E2E_MODE: "verify", PATH: process.env.PATH ?? "" },
    stdout: "pipe", stderr: "pipe",
  });
  return child;
}

async function spawnWorker(root: string) {
  const worker = join(dirname(scriptPath), "portfolio-e2e-worker.ts");
  const child = Bun.spawn([process.execPath, "--no-env-file", worker], {
    env: { HOME: root, TMPDIR: process.env.TMPDIR ?? tmpdir(), TABTAB_E2E_HOME: root,
      TABTAB_E2E_MODE: "worker", PATH: process.env.PATH ?? "" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  return code;
}

async function runParent() {
  const root = await mkdtemp(join(tmpdir(), "tabtab-e2e."));
  const privateRoot = await realpath(root);
  try {
    const child = await spawnVerifier(privateRoot);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
    process.exitCode = code;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runVerifier(root: string) {
  if (!root || homedir() !== root) throw new Error("verifier HOME is not the private fixture root");
  const actual = await realpath(root);
  const privateTmp = await realpath(tmpdir());
  const entries = new Set(await readdir(root));
  if (actual !== root || !root.startsWith(privateTmp)
    || entries.has(".codex") || entries.has(".dsh") || entries.has("current-project")) {
    throw new Error("verifier root is not a new private fixture directory");
  }
  process.exitCode = await spawnWorker(root);
}

if (mode === "verify") await runVerifier(configuredRoot);
else await runParent();
