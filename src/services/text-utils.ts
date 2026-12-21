import { load } from 'cheerio';

export function normalizeText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const ENCODED_HTML_TAG_PATTERN =
  /&lt;\/?(?:p|div|br|li|ul|ol|tr|td|th|h[1-6]|section|article|strong|em|b|i|span|a)\b/i;

export function stripHtml(raw: string): string {
  if (!raw) return '';
  if (!/[<&]/.test(raw)) {
    return raw.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  let input = raw;
  if (ENCODED_HTML_TAG_PATTERN.test(input)) {
    input = load(input).text();
  }

  const withBreaks = input
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:p|div|li|tr|h[1-6]|section|article|header|footer|ul|ol|blockquote|dd|dt|table)\b[^>]*>/gi, '\n')
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<\/?(?:strong|b|em|i|span|a|label|small|u)\b[^>]*>/gi, ' ');

  const $ = load(withBreaks);
  $('script, style, noscript').remove();

  return $.text()
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function hasWholePhrase(normalizedHaystack: string, normalizedPhrase: string): boolean {
  const needle = normalizedPhrase.trim();
  if (!needle) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(needle)}(?:$|[^a-z0-9])`, 'i');
  return pattern.test(normalizedHaystack);
}

/**
 * Matches a keyword safely against both raw and normalized text.
 * Very short acronyms (<= 2 chars like "ti", "rh", "dp", "qa") require exact
 * uppercase word boundaries in the original text (e.g. "TI", "RH") unless the
 * acronym is "ti" with dots ("t.i"), avoiding accidental matches on Portuguese words.
 */
export function matchesKeywordSafely(
  rawText: string,
  normalizedText: string,
  keyword: string,
): boolean {
  const normKw = normalizeText(keyword);
  if (!normKw) return false;

  if (normKw.length <= 2) {
    const upperRegex = new RegExp(
      `(?:^|[^A-Za-zÀ-ÿ0-9])${escapeRegex(normKw.toUpperCase())}(?:$|[^A-Za-zÀ-ÿ0-9])`,
    );
    return upperRegex.test(rawText);
  }

  return hasWholePhrase(normalizedText, normKw);
}

export function truncateText(text: string, maxLength: number): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}

export function formatBrlCurrency(value: number | null | undefined): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(value);
}
