/** bun run src/card-cli.ts --recent 10 --html  |  --session <file> [--debug] */
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  cacheDirectory, cardText, findRecentSessions, generateCard, loadCloudAccess, sessionKind,
  type ParsedCard, type SelectedSession,
} from "./session-card";

type Options = { recent?: number; session?: string; html?: boolean; debug?: boolean; help?: boolean };
type DisplayCard = ParsedCard & { mtimeMs: number };
const usage = "用法：--recent 10 或 --session <会话文件>，可加 --html 打开网页，或加 --debug 查看详情。";

function parseArgs(argv: string[]): Options {
  const options: Options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--recent") {
      const value = Number(argv[++index]);
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(usage);
      options.recent = value;
    } else if (arg === "--session") {
      const value = argv[++index];
      if (!value || !sessionKind(value)) throw new Error(usage);
      options.session = resolve(value);
    } else if (arg === "--html") options.html = true;
    else if (arg === "--debug") options.debug = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(usage);
  }
  if (options.session && options.recent) throw new Error(usage);
  if (!options.session && !options.recent && !options.html && !options.help) throw new Error(usage);
  return options;
}

export function relativeTime(mtimeMs: number, now = Date.now()): string {
  const minutes = Math.floor((now - mtimeMs) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

// Only these fields may reach either view, including on a cache hit.
function display(card: DisplayCard, now: number) {
  return {
    title: card.degraded ? "未能生成" : cardText(card.title, true),
    time: relativeTime(card.mtimeMs, now),
    why: cardText(card.why),
    progress: cardText(card.progress),
  };
}

export function renderTerminal(card: DisplayCard, now = Date.now()): string {
  const { title, time, why, progress } = display(card, now);
  return `${title}　${time}\n为什么做　${why}\n做到哪了　${progress}`;
}

export function renderHTML(cards: readonly DisplayCard[], now = Date.now()): string {
  const articles = [...cards].sort((a, b) => b.mtimeMs - a.mtimeMs).map(card => {
    const { title, time, why, progress } = display(card, now);
    return `<article>
  <header><h2>${Bun.escapeHTML(title)}</h2><span>${Bun.escapeHTML(time)}</span></header>
  <dl><dt>为什么做</dt><dd>${Bun.escapeHTML(why)}</dd>
  <dt>做到哪了</dt><dd>${Bun.escapeHTML(progress)}</dd></dl>
</article>`;
  }).join("\n");
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>最近的对话</title>
<style>
* { box-sizing: border-box }
body { margin: 0; background: #f4f6f5; color: #182b29; font: 1.25rem/1.7 system-ui, "PingFang SC", sans-serif }
main { width: min(46em, 94%); margin: 2em auto 4em }
h1 { font-size: 1.65em; margin: 0 0 .65em }
article { margin-bottom: 1em; padding: 1.2em 1.5em; border: 1px solid #d8e1de; border-radius: 16px; background: white; break-inside: avoid }
header { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: .3em 1em }
h2 { margin: 0; font-size: 1.3em; line-height: 1.45; overflow-wrap: anywhere }
span { font-size: .9em; color: #526461 }
dl { display: grid; grid-template-columns: max-content 1fr; gap: .55em 1.1em; margin: .85em 0 0; border-top: 1px solid #e4ebe8; padding-top: .85em }
dt { color: #096357; font-weight: 650 }
dd { margin: 0; overflow-wrap: anywhere }
@media (max-width: 36em) {
  main { margin-top: 1em } article { padding: 1em }
  dl { display: block } dt + dd + dt { margin-top: .6em }
}
</style>
</head>
<body><main><h1>最近的对话</h1>
${articles || "<p>暂时没有符合条件的对话。</p>"}
</main></body>
</html>\n`;
}

async function openHTML(cards: DisplayCard[], now: number, debug: boolean) {
  const directory = cacheDirectory();
  const path = join(directory, "index.html");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(path, renderHTML(cards, now), { mode: 0o600 });
  if (debug) console.error(path);
  const opened = spawnSync("open", [path], { encoding: "utf8" });
  if (opened.status !== 0) {
    if (debug) console.error(opened.error ?? opened.stderr);
    console.error("网页已生成，但没能自动打开。");
    process.exitCode = 1;
  }
}

async function main(options: Options) {
  if (options.help) return console.log(usage);
  const debug = !!options.debug;
  const sessions: { path: string; selected?: SelectedSession }[] = options.session
    ? [{ path: options.session }]
    : (await findRecentSessions({ limit: options.recent ?? 10 })).map(selected => ({ path: selected.entry.path, selected }));
  const cards: DisplayCard[] = [];
  const now = Date.now();
  if (!sessions.length) console.log("没有找到符合条件的会话（至少两次用户发言）。");
  const access = sessions.length ? await loadCloudAccess() : undefined;
  for (const { path, selected } of sessions) {
    if (debug) console.error(path);
    try {
      const result = await generateCard(path, { access, entry: selected?.entry, messages: selected?.messages });
      cards.push(result.card);
      if (debug) {
        const source = result.card.degraded ? "未写入缓存" : result.cached ? "缓存命中" : "新生成";
        console.error(source, result.card.model, `${result.elapsedMs}ms`, result.usage ?? "");
      }
    } catch (error) {
      if (debug) console.error(error);
      process.exitCode = 1;
      cards.push({
        title: "未能生成", degraded: true, mtimeMs: selected?.entry.mtimeMs ?? now,
        why: "暂时无法读取对话或生成摘要。", progress: "请稍后再试。",
      });
    }
    if (cards.length > 1) console.log();
    console.log(renderTerminal(cards[cards.length - 1], now));
  }
  if (options.html) await openHTML(cards, now, debug);
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  try {
    await main(parseArgs(argv));
  } catch (error) {
    if (argv.includes("--debug")) console.error(error);
    console.error(error instanceof Error && error.message === usage ? usage : "操作失败，请加 --debug 查看详情。");
    process.exitCode = 1;
  }
}
