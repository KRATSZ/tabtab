type Message = { role: string; content: string };
export type Chat = { model: string; stream?: boolean; messages: Message[] };

export function startMock() {
  const requests: Chat[] = [];
  let cancellations = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/observations") return Response.json({ count: requests.length, cancellations });
      if (path !== "/v1/chat/completions" || request.method !== "POST") return new Response(null, { status: 404 });
      const payload = await request.json() as Chat;
      requests.push(payload);
      if (payload.messages.length === 1) {
        const key = request.headers.get("Authorization");
        if (key === "Bearer test-denied") return new Response("mock rejected the key", { status: 401 });
        if (key === "Bearer test-quota") return new Response("mock limited requests", { status: 429 });
        const expectedModel = payload.stream ? "test-continuation" : "test-brief";
        if (key !== "Bearer test-connection" || payload.model !== expectedModel) {
          return new Response("mock rejected parameters", { status: 400 });
        }
        if (payload.stream) return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
        return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
      }
      const input = payload.messages[1].content;
      const user: string = payload.stream ? JSON.parse(input).prefix : input;
      if (user.includes("fixture-300ms")) await Bun.sleep(300);
      if (user.includes("fixture-1200ms")) await Bun.sleep(1200);
      if (user.includes("fixture-rate-limit")) return new Response("rate limited", {
        status: 429, headers: { "Retry-After": "1" },
      });
      if (user.includes("fixture-http-error")) return new Response("provider failure", { status: 500 });
      if (user.includes("fixture-invalid-json")) {
        return payload.stream ? new Response("data: {invalid}\n\n") : new Response("{invalid");
      }
      if (user.includes("fixture-slow")) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
          },
          cancel() { if (payload.stream) cancellations++; },
        }));
      }
      if (payload.stream) {
        return new Response('data: {"choices":[{"delta":{"content":" then verify ✅"}}]}\n\ndata: [DONE]\n\n',
          { headers: { "Content-Type": "text/event-stream" } });
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        status_line: "Mock brief ready", next_prompts: ["Run the checks"], compact_brief: "Mock scope",
      }) } }] });
    },
  });
  return { server, requests, baseURL: new URL("v1", server.url).href, cancellations: () => cancellations };
}

if (import.meta.main) {
  const mock = startMock();
  if (process.argv[2]) await Bun.write(process.argv[2], mock.baseURL);
}
