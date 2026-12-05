export const MIN_SEARCH_TOKEN_LENGTH = 2;
export const MAX_SEARCH_PREFIX_LENGTH = 20;
export const MAX_SEARCH_TOKENS = 500;
export const NOTE_EXCERPT_MAX_LENGTH = 200;

export interface SearchableChecklist {
  title: string;
  items?: ReadonlyArray<{ text: string }>;
}

export interface SearchableCardContent {
  title: string;
  description?: string | null;
  checklists?: ReadonlyArray<SearchableChecklist> | null;
}

/**
 * Normalizes text into lowercase alphanumeric words, folding accents and
 * dropping tokens shorter than MIN_SEARCH_TOKEN_LENGTH.
 */
function extractNormalizedWords(text: string): string[] {
  const folded = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const rawParts = folded.split(/[^a-z0-9]+/);
  const words: string[] = [];

  for (const part of rawParts) {
    if (part.length < MIN_SEARCH_TOKEN_LENGTH) {
      continue;
    }
    words.push(part.slice(0, MAX_SEARCH_PREFIX_LENGTH));
  }

  return words;
}

/**
 * Tokenizes a user search query into unique normalized terms in query order.
 */
export function tokenizeQuery(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];

  for (const word of extractNormalizedWords(query)) {
    if (!seen.has(word)) {
      seen.add(word);
      tokens.push(word);
    }
  }

  return tokens;
}

/**
 * Builds deduplicated full-word and prefix search tokens for a card,
 * prioritizing title, then checklists, then description within MAX_SEARCH_TOKENS.
 */
export function buildSearchTokens(content: SearchableCardContent): string[] {
  const orderedWords: string[] = [];

  orderedWords.push(...extractNormalizedWords(content.title));

  if (content.checklists) {
    for (const checklist of content.checklists) {
      orderedWords.push(...extractNormalizedWords(checklist.title));
      if (checklist.items) {
        for (const item of checklist.items) {
          orderedWords.push(...extractNormalizedWords(item.text));
        }
      }
    }
  }

  if (content.description) {
    orderedWords.push(...extractNormalizedWords(content.description));
  }

  const tokens = new Set<string>();

  // Pass 1: Add full words in priority order so title/checklist terms are never evicted.
  for (const word of orderedWords) {
    if (tokens.size >= MAX_SEARCH_TOKENS) {
      return Array.from(tokens);
    }
    tokens.add(word);
  }

  // Pass 2: Add prefix tokens (lengths 2..20) in priority order up to MAX_SEARCH_TOKENS.
  for (const word of orderedWords) {
    const maxLen = Math.min(word.length, MAX_SEARCH_PREFIX_LENGTH);
    for (let len = MIN_SEARCH_TOKEN_LENGTH; len <= maxLen; len += 1) {
      if (tokens.size >= MAX_SEARCH_TOKENS) {
        return Array.from(tokens);
      }
      tokens.add(word.slice(0, len));
    }
  }

  return Array.from(tokens);
}

export interface SearchableNoteContent {
  title: string;
  body?: string | null;
}

/**
 * Builds note search tokens with the card rules: title words first, then body,
 * then prefixes, capped at MAX_SEARCH_TOKENS.
 */
export function buildNoteSearchTokens(content: SearchableNoteContent): string[] {
  return buildSearchTokens({
    title: content.title,
    description: content.body ?? '',
  });
}

function foldForSearch(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/**
 * Returns a single-line excerpt of at most `maxLength` characters.
 * An empty query uses the start of the body. Otherwise the excerpt is centered
 * on the earliest query token. Accent-folded text is used when folding changes
 * the string length, so the slice stays aligned with the match.
 */
export function buildNoteSearchExcerpt(
  body: string,
  query: string,
  maxLength: number = NOTE_EXCERPT_MAX_LENGTH,
): string {
  if (maxLength <= 0) {
    return '';
  }

  const collapsed = body.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) {
    return '';
  }

  const folded = foldForSearch(collapsed);
  const source = folded.length === collapsed.length ? collapsed : folded;
  const tokens = tokenizeQuery(query);

  let matchAt = -1;
  let matchLength = 0;
  for (const token of tokens) {
    const index = folded.indexOf(token);
    if (index !== -1 && (matchAt === -1 || index < matchAt)) {
      matchAt = index;
      matchLength = token.length;
    }
  }

  if (matchAt === -1) {
    return source.slice(0, maxLength);
  }

  const idealStart = Math.max(0, matchAt - Math.floor((maxLength - matchLength) / 2));
  let start = idealStart;
  if (start > 0) {
    const space = source.lastIndexOf(' ', start);
    if (space !== -1 && start - space < 24) {
      start = space + 1;
    }
  }

  const prefix = start > 0 ? '…' : '';
  const budget = maxLength - prefix.length;
  return `${prefix}${source.slice(start, start + budget).trim()}`.slice(0, maxLength);
}

/**
 * Returns true if every normalized query token exists in the document's searchTokens.
 */
export function matchesSearchQuery(searchTokens: readonly string[], query: string): boolean {
  const queryTokens = tokenizeQuery(query);
  if (queryTokens.length === 0) {
    return true;
  }

  const tokenSet = new Set(searchTokens);
  return queryTokens.every((token) => tokenSet.has(token));
}
