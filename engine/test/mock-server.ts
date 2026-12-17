export function startMock() {
  const requests: { model: string; messages: { content: string }[] }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions" || request.method !== "POST") {
        return new Response(null, { status: 404 });
      }
      const payload = await request.json() as typeof requests[number];
      requests.push(payload);
      const key = request.headers.get("Authorization");
      if (key === "Bearer test-denied") return new Response(null, { status: 401 });
      if (key === "Bearer test-quota") return new Response(null, { status: 429 });
      if (payload.messages.length === 1 && (key !== "Bearer test-connection" || payload.model !== "test-card")) {
        return new Response(null, { status: 400 });
      }
      const content = payload.messages.length === 1 ? { ok: true } : {
        title: "整理课程", why: "方便复习。", progress: "已经整理完第一节。", remind: "先核对课程安排。",
      };
      return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
    },
  });
  return { server, requests, baseURL: new URL("v1", server.url).href };
}

if (import.meta.main) {
  const mock = startMock();
  if (process.argv[2]) await Bun.write(process.argv[2], mock.baseURL);
}
