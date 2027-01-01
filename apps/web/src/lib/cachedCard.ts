import type { QueryClient } from '@tanstack/react-query';
import type { Card } from '@agent-kanban/shared';

interface CardsPageCache {
  cards?: readonly Card[];
}

interface PaginatedCardsCache {
  pages?: ReadonlyArray<CardsPageCache>;
}

function isCardLike(value: unknown): value is Card {
  return (
    typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string'
  );
}

export function findCachedCard(queryClient: QueryClient, cardId: string): Card | undefined {
  if (!cardId) {
    return undefined;
  }

  const queries = queryClient.getQueriesData<unknown>({ queryKey: ['cards'] });
  for (const [, data] of queries) {
    if (!data) {
      continue;
    }
    if (Array.isArray(data)) {
      const match = data.find((item): item is Card => isCardLike(item) && item.id === cardId);
      if (match) {
        return match;
      }
      continue;
    }
    if (typeof data === 'object') {
      if ('cards' in data && Array.isArray((data as CardsPageCache).cards)) {
        const match = (data as CardsPageCache).cards?.find((card) => card.id === cardId);
        if (match) {
          return match;
        }
      }
      if ('pages' in data && Array.isArray((data as PaginatedCardsCache).pages)) {
        for (const page of (data as PaginatedCardsCache).pages ?? []) {
          if (!Array.isArray(page?.cards)) {
            continue;
          }
          const match = page.cards.find((card) => card.id === cardId);
          if (match) {
            return match;
          }
        }
      }
    }
  }

  return undefined;
}
