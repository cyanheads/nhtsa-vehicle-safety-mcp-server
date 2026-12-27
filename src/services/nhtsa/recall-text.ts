/**
 * @fileoverview Plain text for the paired links and superscripts in NHTSA recall narratives.
 * @module services/nhtsa/recall-text
 */

/** Only the scheme and host ignore case. URL normalization could erase distinct paths. */
function repeatsAddress(label: string, href: string): boolean {
  if (!label || label === href) return true;
  const schemeEnd = href.indexOf('://') + 3;
  const address = href.slice(schemeEnd);
  const boundary = address.search(/[/?#]/);
  const authority = boundary < 0 ? address : address.slice(0, boundary);
  const suffix = address.slice(authority.length);
  const candidate = label.toLowerCase().startsWith(href.slice(0, schemeEnd).toLowerCase())
    ? label.slice(schemeEnd)
    : label;
  return (
    !authority.includes('@') &&
    candidate.slice(0, authority.length).toLowerCase() === authority.toLowerCase() &&
    candidate.slice(authority.length) === suffix
  );
}

/** Match only the forms in the reports. Preserve unrelated markup, entities and comparisons. */
export function recallText(raw?: string | null): string | undefined {
  if (typeof raw !== 'string') return;
  if (!raw.includes('<')) return raw.trim() || undefined;
  const text = raw
    .replace(/<sup\s*>([^<]*)<\/sup\s*>/gi, '$1')
    .replace(
      /<a\s+href\s*=\s*(["']?)(https?:\/\/[^\s"'<>]+)\1\s*>([^<]*)<\/a\s*>/gi,
      (original: string, _quote: string, href: string, content: string) => {
        if (!URL.canParse(href)) return original;
        const label = content.trim();
        return repeatsAddress(label, href) ? href : `${label} (${href})`;
      },
    );
  return text.trim() || undefined;
}
