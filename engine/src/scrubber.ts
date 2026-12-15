const replacement = "[REDACTED]";
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const credentialName = "(?!(?:primary|foreign|public|object|cache|sort|partition|keyboard)_?key\\b)" +
  "(?:[a-z0-9]+_)*(?:(?:api|access|client|private|signing|encryption)_?key|(?:client|api)_?secret|secret|token|key|password)(?:_[a-z0-9]+)*";
const assignment = new RegExp(
  String.raw`\b(?:export[ \t]+)?${credentialName}[ \t]*=[ \t]*(?![=])(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'[^']*(?:'|$)|[^=\r\n][^\r\n]*)`, "gi");
const property = new RegExp(
  String.raw`(?<![\w])["']?${credentialName}["']?[ \t]*:[ \t]*(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s,;}]+)`, "gi");
const sensitiveHeader = /(?<![\w-])(["']?)(authorization|cookie|set-cookie)\1[ \t]*(?::|=)[ \t]*/giu;
const nextSensitiveHeader = /[\s;,](?:["']?)(?:authorization|cookie|set-cookie)(?:["']?)\s*(?::|=)/giu;
const sentenceEnd = /[\r\n。！？]/gu;
const patterns = [
  /\b(?:Bearer|Basic)[ \t]+[^\s"'<>]+/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/"'<>@]+:[^\s/"'<>@]*@/gi,
  /\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,4}/g,
  /\b(?:sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA|ASCA)[A-Z0-9]{16}|(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}|(?:https?:\/\/)?hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+)/g,
  /\b(?:AIza[A-Za-z0-9_-]{35}|glpat-[A-Za-z0-9_-]{20,}|(?:npm_|hf_)[A-Za-z0-9]{24,}|pypi-[A-Za-z0-9_-]{20,})/g,
];

function entropy(token: string): number {
  const frequencies = new Map<string, number>();
  for (const char of token) frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
  return [...frequencies.values()].reduce((total, count) => {
    const probability = count / token.length;
    return total - probability * Math.log2(probability);
  }, 0);
}

function quotedEnd(source: string, start: number): number | undefined {
  const quote = source[start];
  if (quote !== "'" && quote !== '"') return undefined;
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === "\\") {
      index++;
    } else if (source[index] === quote) {
      return index + 1;
    }
  }
  return source.length;
}

function bracketedEnd(source: string, start: number): number | undefined {
  const opening = source[start];
  if (opening !== "[" && opening !== "{") return undefined;
  const closing = opening === "[" ? "]" : "}";
  let depth = 0;
  let quote: string | undefined;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      if (char === "\\") index++;
      else if (char === quote) quote = undefined;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === opening) {
      depth++;
    } else if (char === closing && --depth === 0) {
      return index + 1;
    }
  }
  return source.length;
}

function headerValueEnd(source: string, start: number): number {
  const quoted = quotedEnd(source, start);
  if (quoted !== undefined) return quoted;
  const bracketed = bracketedEnd(source, start);
  if (bracketed !== undefined) return bracketed;

  let end = source.length;
  nextSensitiveHeader.lastIndex = start;
  const nextHeader = nextSensitiveHeader.exec(source);
  if (nextHeader) end = Math.min(end, nextHeader.index);
  sentenceEnd.lastIndex = start;
  const sentence = sentenceEnd.exec(source);
  if (sentence) end = Math.min(end, sentence.index);
  return end;
}

function looksLikeHeaderValue(kind: string, value: string, quotedKey: boolean, assignment: boolean): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (quotedKey || assignment || trimmed.startsWith("'") || trimmed.startsWith('"')) return true;
  if (kind === "authorization") {
    if (/^(?:missing|absent|none|null|undefined|disabled|required|not[ -]?(?:set|provided|available)|header|permission|permissions|yes|no|true|false|denied|granted|allowed|forbidden|pending)$/iu.test(trimmed)) {
      return false;
    }
    return /^(?:Bearer|Basic|Digest|Token|HMAC|DPoP)\s+\S+/iu.test(trimmed)
      || /^(?:[A-Za-z0-9._~+/=-]+)(?:\s*,\s*[A-Za-z0-9._~+/=-]+)+$/u.test(trimmed)
      || /^[A-Za-z0-9._~+/=-]+$/u.test(trimmed);
  }
  return /(?:^|[;,]\s*)[^=;,\s]+=[^=;,\s]+/u.test(trimmed);
}

function scrubSensitiveHeaders(source: string): string {
  let clean = "";
  let cursor = 0;
  sensitiveHeader.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = sensitiveHeader.exec(source))) {
    const valueStart = sensitiveHeader.lastIndex;
    const kind = match[2].toLowerCase();
    const valueEnd = headerValueEnd(source, valueStart);
    const headerValue = source.slice(valueStart, valueEnd);
    const assignment = match[0].includes("=");
    clean += source.slice(cursor, valueStart);
    clean += looksLikeHeaderValue(kind, headerValue, Boolean(match[1]), assignment)
      ? replacement
      : headerValue;
    cursor = valueEnd;
    sensitiveHeader.lastIndex = valueEnd;
  }
  return clean + source.slice(cursor);
}

export class SecretScrubber {
  constructor(private readonly configuredKey?: string) {}

  scrub(source: string): string {
    let clean = scrubSensitiveHeaders(source)
      .replace(privateKey, replacement).replace(assignment, replacement).replace(property, replacement);
    for (const pattern of patterns) clean = clean.replace(pattern, replacement);
    if (this.configuredKey) clean = clean.replaceAll(this.configuredKey, () => replacement);
    return clean.replace(/[A-Za-z0-9_+\/=-]{24,}/g, token => {
      if (/^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/i.test(token)) return token;
      const looksRandom = /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token);
      return looksRandom && entropy(token) >= 3.5 ? replacement : token;
    });
  }
}
