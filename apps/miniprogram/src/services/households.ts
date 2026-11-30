import type { HouseholdSummary } from '@family-meal/shared';
import type { ApiClient } from './api';
import type { SessionStore } from './session';

/** Other members can change the user's roles or membership; their changes show up within this long. */
export const HOUSEHOLD_CACHE_TTL_MS = 60 * 1000;

/**
 * The user's households, shared by every page through the App instance and refetched once it is
 * older than `HOUSEHOLD_CACHE_TTL_MS`. Call `invalidate()` after the user's own membership or role
 * changes (create, join, leave, cook toggle); switching households needs nothing, since `current()`
 * reads the session's household id each time.
 */
export class HouseholdCache {
  private pending: Promise<HouseholdSummary[]> | null = null;
  private fetchedAt = 0;

  constructor(
    private readonly api: ApiClient,
    private readonly session: SessionStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Concurrent callers share one request; a failed request is not cached. */
  list(): Promise<HouseholdSummary[]> {
    if (this.pending === null || this.now() - this.fetchedAt >= HOUSEHOLD_CACHE_TTL_MS) {
      const request = this.api.request<{ households: HouseholdSummary[] }>({ path: '/households' })
        .then(body => body.households);
      this.pending = request;
      this.fetchedAt = this.now();
      request.catch(() => {
        if (this.pending === request) this.pending = null;
      });
    }
    return this.pending;
  }

  /** The household selected in the session, or null when the user no longer belongs to it. */
  async current(): Promise<HouseholdSummary | null> {
    const households = await this.list();
    const id = this.session.householdId;
    return households.find(household => household.id === id) ?? null;
  }

  invalidate(): void {
    this.pending = null;
  }
}
