/** Pull `FOLLOW-UP: title` lines out of the final agent text. */
export function parseFollowUps(text: string, marker: string, limit = 10): string[] {
  const prefix = marker.trim().toLowerCase();
  if (prefix === '') return [];

  const titles = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim();
    if (!line.toLowerCase().startsWith(prefix)) continue;
    const title = line
      .slice(prefix.length)
      .trim()
      .replace(/^[—–:-]\s*/, '')
      .trim();
    if (title !== '') titles.add(title.slice(0, 200));
    if (titles.size >= limit) break;
  }
  return [...titles];
}

const FOLLOW_UP_STOP_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'for',
  'to',
  'of',
  'in',
  'on',
  'with',
  'from',
  'by',
  'as',
  'at',
  'is',
  'are',
  'be',
  'so',
  'it',
  'its',
  'that',
  'this',
  'into',
]);

/** Canonical form for comparing follow-up titles across sources. */
export function normalizeFollowUpTitle(title: string): string {
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function significantTitleTokens(title: string): Set<string> {
  const normalized = normalizeFollowUpTitle(title);
  if (normalized === '') return new Set();
  return new Set(normalized.split(' ').filter((token) => !FOLLOW_UP_STOP_WORDS.has(token)));
}

/**
 * True when two follow-up titles are the same wording after normalization, or a
 * short title's significant tokens are almost fully contained in the other.
 * Conservative on purpose: semantic paraphrases are left to people.
 */
export function isNearDuplicateFollowUpTitle(left: string, right: string): boolean {
  const normalizedLeft = normalizeFollowUpTitle(left);
  const normalizedRight = normalizeFollowUpTitle(right);
  if (normalizedLeft === '' || normalizedRight === '') return false;
  if (normalizedLeft === normalizedRight) return true;

  const leftTokens = significantTitleTokens(left);
  const rightTokens = significantTitleTokens(right);
  const smallest = Math.min(leftTokens.size, rightTokens.size);
  if (smallest < 3) return false;

  let shared = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) shared += 1;
  }
  return shared / smallest >= 0.8;
}
