const replacement = "[REDACTED]";
const privateKey = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const assignment = /\b(?:export[ \t]+)?(?=[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD))[A-Z_][A-Z0-9_]*[ \t]*=[ \t]*(?:"(?:\\[\s\S]|[^"\\])*(?:"|\\?$)|'[^']*(?:'|$)|[^\r\n]*)/gi;
const patterns = [
  /\bBearer[ \t]+[^\s"'<>]+/gi,
  /\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,4}/g,
  /\b(?:sk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA|ASCA)[A-Z0-9]{16}|(?:xox[a-z]|xapp)-[A-Za-z0-9-]{10,}|(?:https?:\/\/)?hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+)/g,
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
  scrub(source: string): string {
    let clean = source.replace(privateKey, replacement);
    clean = clean.replace(assignment, replacement);
    for (const pattern of patterns) clean = clean.replace(pattern, replacement);
    return clean.replace(/[A-Za-z0-9_+\/=\-]{24,}/g, token => entropy(token) >= 3.5 ? replacement : token);
  }
}
