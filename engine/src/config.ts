export interface CloudConfig {
  BASE_URL?: string;
  API_KEY?: string;
  MODEL?: string;
  COMPLETION_MODEL?: string;
}

const cloudKeys = ["BASE_URL", "API_KEY", "MODEL", "COMPLETION_MODEL"] as const;

export function chatCompletionsURL(base = "https://api.openai.com/v1"): URL | undefined {
  if (!/^https?:\/\//i.test(base)) return;
  const url = URL.parse(base);
  if (!url || url.username || url.password || url.search || url.hash) return;
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) return;
  url.pathname = path + "/chat/completions";
  return url;
}

export function cloudConfig(file: unknown, environment: NodeJS.ProcessEnv) {
  const config = file && typeof file === "object" ? file as Record<string, unknown> : {};
  const cloud: CloudConfig = {};
  let configurationIssue: string | undefined;
  for (const key of cloudKeys) {
    const value = environment[key] ?? config[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value !== "string") configurationIssue ??= key.toLowerCase();
    else if (value.trim()) cloud[key] = value.trim();
  }
  if (!chatCompletionsURL(cloud.BASE_URL)) configurationIssue ??= "base_url";
  if (configurationIssue) cloud.BASE_URL = "";
  return { cloud, configurationIssue, cloudEnabled: Boolean(cloud.API_KEY && !configurationIssue) };
}


export function modelRequest(endpoint: URL, key: string, body: object, signal: AbortSignal): RequestInit {
  return {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    redirect: "error",
    signal,
    body: JSON.stringify({
      ...(endpoint.hostname === "api.deepseek.com" ? { thinking: { type: "disabled" } } : {}),
      ...body,
    }),
  };
}
