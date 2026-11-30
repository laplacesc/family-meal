import type { SessionStore } from './session';

export type ListKind = 'dishes' | 'meals';

/** What a list page was showing when it last loaded its first page. */
export interface ListSnapshot {
  version: number;
  householdId: string | null;
  at: number;
}

/** Other members' changes show up at most this long after the list last loaded. */
export const LIST_STALE_MS = 5 * 60 * 1000;

/**
 * Tells list pages whether returning to them needs a reload, so a list the user paged through
 * survives a visit to a detail page that changed nothing.
 */
export class ChangeTracker {
  private readonly versions: Record<ListKind, number> = { dishes: 0, meals: 0 };

  constructor(private readonly session: SessionStore, private readonly now: () => number = Date.now) {}

  /** Call after a successful write that can change what these lists show. */
  touch(...kinds: ListKind[]): void {
    for (const kind of kinds) this.versions[kind] += 1;
  }

  /** Take it before the request starts, so a write landing meanwhile still triggers the next reload. */
  snapshot(kind: ListKind): ListSnapshot {
    return { version: this.versions[kind], householdId: this.session.householdId, at: this.now() };
  }

  isStale(kind: ListKind, loaded: ListSnapshot | null): boolean {
    return loaded === null
      || loaded.version !== this.versions[kind]
      || loaded.householdId !== this.session.householdId
      || this.now() - loaded.at >= LIST_STALE_MS;
  }
}
