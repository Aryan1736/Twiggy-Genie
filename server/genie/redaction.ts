export function redact(text: string, privateValues: readonly (string | null | undefined)[] = []) {
  let safe = text;
  for (const value of privateValues) {
    if (!value || value.length < 3) continue;
    const escaped = value.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
    safe = safe.replace(new RegExp(escaped, 'gi'), '[private]');
  }
  return safe
    .replace(/\b(?:postgres(?:ql)?|https?):\/\/[^\s<>"']+/gi, '[url]')
    .replace(/(?<![A-Za-z0-9_-])(?:Bearer\s+)?[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gi, '[credential]')
    .replace(/\bAIza[A-Za-z0-9_-]{25,}\b/g, '[credential]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[email]')
    .replace(/\b(?:delivery\s+)?address\s*(?::|=|is\b)[^\n]*/gi, '[address]')
    .replace(/\b(?:lat(?:itude)?|lng|lon(?:gitude)?)\s*[:=]?\s*-?\d{1,3}\.\d+/gi, '[coordinates]')
    .replace(/-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g, '[coordinates]');
}
