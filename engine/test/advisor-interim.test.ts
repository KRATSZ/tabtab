import { expect, test } from "bun:test";
import { interimProgress } from "../src/advisor-interim";

test("keeps the latest substantive commentary tied to the current trade-off", () => {
  const result = interimProgress(
    "我先看资料。\n我正在比较 A 和 B：A 更快，但 B 在另一条件下不稳定，尚未决定。",
    "A 和 B 哪个更适合？",
  );
  expect(result).toBe("上次只说到：比较 A 和 B：A 更快，但 B 在另一条件下不稳定，尚未决定，还没看到最终答复。");
  expect(result.length).toBeLessThanOrEqual(80);
});

test("falls back to the user's short question for trivial or ordinary final text", () => {
  expect(interimProgress("我先看看。", "要不要选 A 还是 B？"))
    .toBe("你问：要不要选 A 还是 B？还没看到最终答复。");
  expect(interimProgress("建议选 A，结论是 A 更好。", "A 和 B 哪个更适合？"))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
  expect(interimProgress("目前我建议选 A，A 更好。", "A 和 B 哪个更适合？"))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
});

test("rejects technical wrappers, paths, commands, and sensitive content", () => {
  const focus = "A 和 B 哪个更适合？";
  expect(interimProgress("我正在运行 `git diff /Users/me/project`。", focus))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
  expect(interimProgress("我正在查看 token=secret，A 更快。", focus))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
  expect(interimProgress("<tool>response_item</tool>", focus))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
  expect(interimProgress("assistant: 我正在比较 A 和 B：A 更快。", focus))
    .toBe("上次只说到：比较 A 和 B：A 更快，还没看到最终答复。");
});

test("quotes a remaining first-person reference and never treats unrelated commentary as progress", () => {
  expect(interimProgress("我发现 A 更快，但我还没确认 B。", "A 和 B 哪个更适合？"))
    .toBe("上次只说到：“A 更快，但我还没确认 B”，还没看到最终答复。");
  expect(interimProgress("我正在比较 C 和 D：C 更快。", "A 和 B 哪个更适合？"))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
});

test("does not truncate a long focus or assistant condition", () => {
  const focus = "A 和 B 哪个更适合？";
  expect(interimProgress("我正在比较 A 和 B：A 更快，但 B 在另一条件下不稳定，而且不同条件的复核结果还没有拿到，当前不能决定下一步怎么选，也不能据此替你定案。", focus))
    .toBe("你问：A 和 B 哪个更适合？还没看到最终答复。");
});
