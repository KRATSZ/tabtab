import { expect, test } from "bun:test";
import type { ContextChunk } from "../src/adapters";
import { localBrief } from "../src/brief";

test("HUD next-step suggestions prioritize the latest goal over a stale deployment task", () => {
  const oldTask = "Deploy to production";
  const session: ContextChunk = {
    id: "codex",
    text: [
      `user: ${oldTask}`,
      "assistant: Deployment is on hold.",
      "user: Implement HUD fix",
    ].join("\n"),
  };
  const staleProgress: ContextChunk = {
    id: "progress",
    text: `- [ ] ${oldTask}`,
    tasks: [oldTask],
  };

  const { next_prompts } = localBrief([session, staleProgress]);
  const deploymentPrompts = next_prompts.filter(prompt =>
    /\bdeploy(?:s|ed|ing|ment)?\b|\bproduction\b|部署|上线|生产环境/iu.test(prompt));

  expect({ firstPrompt: next_prompts[0], deploymentPrompts }).toEqual({
    firstPrompt: expect.stringMatching(/\bHUD\b|浮窗|悬浮栏/iu),
    deploymentPrompts: [],
  });
});
