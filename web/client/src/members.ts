/** What a chat says of its members (connector.ts Chat.participants). */
export interface MemberList {
  items?: readonly unknown[];
  hasMore?: boolean;
  total?: number;
}

/**
 * How many members a chat has, when known: its total, else the size of its list when the list is whole; nothing for a
 * partial list without a total (a connector that only knows the members seen writing, as Zalo's groups). The mobile app
 * counts the same way.
 */
export function memberCount(p: MemberList | undefined): number | undefined {
  if (!p) return undefined;
  if (typeof p.total === 'number' && p.total > 0) return p.total;
  if (p.hasMore || !p.items?.length) return undefined;
  return p.items.length;
}
