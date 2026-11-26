const replacement = "[REDACTED]";
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const credentialName = "(?!(?:primary|foreign|public|object|cache|sort|partition|keyboard)_?key\\b)" +
  "(?:[a-z0-9]+_)*(?:(?:api|access|client|private|signing|encryption)_?key|(?:client|api)_?secret|secret|token|key|password)(?:_[a-z0-9]+)*";
const assignment = new RegExp(
  String.raw`\b(?:export[ \t]+)?${credentialName}[ \t]*=[ \t]*(?![=])(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'[^']*(?:'|$)|[^=\r\n][^\r\n]*)`, "gi");
const property = new RegExp(
  String.raw`(?<![\w])["']?${credentialName}["']?[ \t]*:[ \t]*(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'(?:\\[\s\S]|[^'\\])*(?:'|\\?$)|[^\s,;}]+)`, "gi");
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

export class SecretScrubber {
  constructor(private readonly configuredKey?: string) {}

  scrub(source: string): string {
    let clean = source.replace(privateKey, replacement).replace(assignment, replacement).replace(property, replacement);
    for (const pattern of patterns) clean = clean.replace(pattern, replacement);
    if (this.configuredKey) clean = clean.replaceAll(this.configuredKey, () => replacement);
    return clean.replace(/[A-Za-z0-9_+\/=-]{24,}/g, token => {
      if (/^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/i.test(token)) return token;
      const looksRandom = /[A-Z]/.test(token) && /[a-z]/.test(token) && /\d/.test(token);
      return looksRandom && entropy(token) >= 3.5 ? replacement : token;
    });
  }
}
