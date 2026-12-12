type ModelChunk = {
  choices?: { delta?: { content?: string } }[];
  error?: { message?: string };
};

// Only completed strings inside the suggestion array are eligible for publication.
function completedPrompts(content: string): string[] {
  const string = /"(?:\\[\s\S]|[^"\\])*"/gu;
  let token: RegExpExecArray | null;
  while ((token = string.exec(content))) {
    if (token[0] !== '"next_prompts"') continue;
    const opening = /^\s*:\s*\[/u.exec(content.slice(string.lastIndex));
    if (!opening) continue;
    const prompts: string[] = [];
    let rest = content.slice(string.lastIndex + opening[0].length);
    while (prompts.length < 3) {
      const item = /^\s*("(?:\\[\s\S]|[^"\\])*")\s*([,\]，、])/u.exec(rest);
      if (!item) break;
      try { prompts.push(JSON.parse(item[1]) as string); }
      catch { return prompts; }
      if (item[2] === "]") break;
      rest = rest.slice(item[0].length);
    }
    return prompts;
  }
  return [];
}

export async function readBriefStream(response: Response, onPrompts: (prompts: string[]) => void) {
  if (!response.body) return "";
  let pending = "";
  let content = "";
  let delivered = 0;
  const receive = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]" || !data) return;
    const chunk = JSON.parse(data) as ModelChunk;
    if (chunk.error) throw new Error("Brief stream failed");
    const delta = chunk.choices?.[0]?.delta?.content;
    if (!delta) return;
    content += delta;
    const prompts = completedPrompts(content);
    if (prompts.length <= delivered) return;
    delivered = prompts.length;
    onPrompts(prompts);
  };
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) receive(line);
  }
  if (pending) receive(pending);
  return content;
}
