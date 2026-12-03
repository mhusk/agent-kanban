import { normalizeTag, type User } from '@agent-kanban/shared';

export interface BoardFilters {
  person: string;
  tags: string[];
}

export interface BoardFilterCard {
  tags: readonly string[];
  assignedUserIds: readonly string[];
}

export type PersonResolution =
  | { status: 'all' }
  | { status: 'me'; userId: string }
  | { status: 'member'; userId: string; handle: string; displayName: string }
  | { status: 'loading'; token: string }
  | { status: 'unknown'; token: string };

export interface PersonFilterOption {
  token: string;
  label: string;
}

export interface BoardFilterCounts {
  people: Record<string, number>;
  tags: Record<string, number>;
}

export interface QuickAddFilterDefaults {
  assignedUserIds: string[];
  awareUserIds: string[];
  tags: string[];
}

const EMPTY_FILTERS: BoardFilters = { person: 'all', tags: [] };

function personToken(raw: string | null): string {
  const trimmed = raw?.trim() ?? '';
  if (trimmed.length === 0) {
    return 'all';
  }
  return trimmed.replace(/^@+/, '').toLowerCase();
}

function tagTokens(params: URLSearchParams): string[] {
  const tags: string[] = [];
  for (const value of params.getAll('tag')) {
    for (const part of value.split(',')) {
      const tag = normalizeTag(part);
      if (tag.length > 0) {
        tags.push(tag);
      }
    }
  }
  return [...new Set(tags)].sort((left, right) => left.localeCompare(right));
}

export function parseBoardFiltersFromSearch(searchParams: URLSearchParams): BoardFilters {
  return {
    person: personToken(searchParams.get('person')),
    tags: tagTokens(searchParams),
  };
}

function matchingUser(token: string, users: readonly User[]): User | null {
  return (
    users.find((user) => user.id.toLowerCase() === token || user.handle.toLowerCase() === token) ??
    null
  );
}

export function resolvePersonFilterUser(
  personFilter: string,
  users: readonly User[],
  currentUserId: string,
): PersonResolution {
  const token = personToken(personFilter);
  if (token === 'all') {
    return { status: 'all' };
  }
  if (token === 'me') {
    return { status: 'me', userId: currentUserId };
  }
  const user = matchingUser(token, users);
  if (user) {
    return {
      status: 'member',
      userId: user.id,
      handle: user.handle.toLowerCase(),
      displayName: user.displayName,
    };
  }
  if (users.length === 0) {
    return { status: 'loading', token };
  }
  return { status: 'unknown', token };
}

export function personFilterLabel(resolution: PersonResolution): string | null {
  switch (resolution.status) {
    case 'all':
      return null;
    case 'me':
      return 'Assigned to me';
    case 'member':
      return `@${resolution.handle}`;
    case 'loading':
    case 'unknown':
      return `@${resolution.token}`;
    default: {
      const neverResolution: never = resolution;
      return neverResolution;
    }
  }
}

function cardHasTags(card: BoardFilterCard, tags: readonly string[]): boolean {
  if (tags.length === 0) {
    return true;
  }
  const present = new Set(card.tags.map((tag) => normalizeTag(tag)));
  return tags.every((tag) => present.has(tag));
}

function cardHasPerson(
  card: BoardFilterCard,
  resolution: PersonResolution,
  currentUserId: string,
): boolean {
  switch (resolution.status) {
    case 'all':
      return true;
    case 'me':
      return card.assignedUserIds.includes(currentUserId);
    case 'member':
      return card.assignedUserIds.includes(resolution.userId);
    case 'loading':
    case 'unknown':
      return false;
    default: {
      const neverResolution: never = resolution;
      return neverResolution;
    }
  }
}

export function cardMatchesBoardFilters(
  card: BoardFilterCard,
  filters: BoardFilters,
  users: readonly User[],
  currentUserId: string,
): boolean {
  const resolution = resolvePersonFilterUser(filters.person, users, currentUserId);
  return cardHasPerson(card, resolution, currentUserId) && cardHasTags(card, filters.tags);
}

export function serializeBoardFiltersToSearchParams(
  currentParams: URLSearchParams,
  filters: BoardFilters,
  users: readonly User[],
): URLSearchParams {
  const next = new URLSearchParams(currentParams);
  next.delete('person');
  next.delete('tag');
  const token = personToken(filters.person);
  if (token === 'me') {
    next.set('person', 'me');
  } else if (token !== 'all') {
    const user = matchingUser(token, users);
    next.set('person', user ? user.handle.toLowerCase() : token);
  }
  const tags = tagTokens(new URLSearchParams([['tag', filters.tags.join(',')]]));
  if (tags.length > 0) {
    next.set('tag', tags.join(','));
  }
  return next;
}

function optionMatches(label: string, query: string): boolean {
  return label.toLowerCase().includes(query);
}

export function filterBoardOptions(
  query: string,
  users: readonly User[],
  availableTags: readonly string[],
  selectedTags: readonly string[],
  currentUserId: string,
): { people: PersonFilterOption[]; tags: string[] } {
  const needle = query.trim().toLowerCase().replace(/^#/, '');
  const people: PersonFilterOption[] = [
    { token: 'all', label: 'All people' },
    { token: 'me', label: 'Assigned to me' },
    ...users
      .filter((user) => user.id !== currentUserId)
      .sort((left, right) => left.displayName.localeCompare(right.displayName))
      .map((user) => ({
        token: user.id,
        label: `${user.displayName} (@${user.handle})`,
      })),
  ];
  const tags = [
    ...new Set([...availableTags, ...selectedTags].map((tag) => normalizeTag(tag))),
  ].sort((left, right) => left.localeCompare(right));
  if (needle.length === 0) {
    return { people, tags };
  }
  return {
    people: people.filter((option) => optionMatches(option.label, needle)),
    tags: tags.filter((tag) => tag.includes(needle)),
  };
}

export function computeBoardFilterCounts(
  visibleCards: readonly BoardFilterCard[],
  filters: BoardFilters,
  users: readonly User[],
  currentUserId: string,
  availableTags: readonly string[],
): BoardFilterCounts {
  const tags = filterBoardOptions('', users, availableTags, filters.tags, currentUserId).tags;
  const people = filterBoardOptions('', users, availableTags, filters.tags, currentUserId).people;
  const currentCount = visibleCards.filter((card) =>
    cardMatchesBoardFilters(card, filters, users, currentUserId),
  ).length;
  const tagCounts: Record<string, number> = {};
  for (const tag of tags) {
    if (filters.tags.includes(tag)) {
      tagCounts[tag] = currentCount;
      continue;
    }
    tagCounts[tag] = visibleCards.filter((card) =>
      cardMatchesBoardFilters(
        card,
        { person: filters.person, tags: [...filters.tags, tag].sort() },
        users,
        currentUserId,
      ),
    ).length;
  }
  const peopleCounts: Record<string, number> = {};
  for (const option of people) {
    peopleCounts[option.token] = visibleCards.filter((card) =>
      cardMatchesBoardFilters(
        card,
        { person: option.token, tags: filters.tags },
        users,
        currentUserId,
      ),
    ).length;
  }
  return { people: peopleCounts, tags: tagCounts };
}

export function resolveQuickAddFilterDefaults(
  filters: BoardFilters,
  users: readonly User[],
  currentUserId: string,
): QuickAddFilterDefaults {
  const resolution = resolvePersonFilterUser(filters.person, users, currentUserId);
  const assignedUserId = resolution.status === 'member' ? resolution.userId : currentUserId;
  const awareUserIds = users.map((user) => user.id).filter((id) => id !== assignedUserId);
  if (assignedUserId !== currentUserId && !awareUserIds.includes(currentUserId)) {
    awareUserIds.push(currentUserId);
  }
  return {
    assignedUserIds: [assignedUserId],
    awareUserIds,
    tags: [...filters.tags],
  };
}

export function boardFiltersAreActive(filters: BoardFilters): boolean {
  return filters.person !== 'all' || filters.tags.length > 0;
}

export function emptyBoardFilters(): BoardFilters {
  return { ...EMPTY_FILTERS, tags: [] };
}
