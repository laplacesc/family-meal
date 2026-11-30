import { describe, expect, it } from 'vitest';
import { ChangeTracker, LIST_STALE_MS } from '../src/services/changes';
import { SessionStore } from '../src/services/session';
import { MemoryStorage } from './helpers/fake-wx';

function setup() {
  let clock = 1_000;
  const session = new SessionStore(new MemoryStorage());
  session.setHouseholdId('h1');
  const tracker = new ChangeTracker(session, () => clock);
  return { session, tracker, advance: (ms: number) => { clock += ms; } };
}

describe('ChangeTracker', () => {
  it('keeps a loaded list when nothing changed, and reloads it after a write to that list', () => {
    const { tracker } = setup();
    expect(tracker.isStale('dishes', null)).toBe(true);
    const loaded = tracker.snapshot('dishes');
    expect(tracker.isStale('dishes', loaded)).toBe(false);
    tracker.touch('meals');
    expect(tracker.isStale('dishes', loaded)).toBe(false);
    tracker.touch('dishes');
    expect(tracker.isStale('dishes', loaded)).toBe(true);
  });

  it('treats a write that lands while the list request is in flight as unseen', () => {
    const { tracker } = setup();
    const taken = tracker.snapshot('meals');
    tracker.touch('meals');
    expect(tracker.isStale('meals', taken)).toBe(true);
  });

  it('reloads after a household switch or once the list is old enough to miss other members\' changes', () => {
    const { session, tracker, advance } = setup();
    const loaded = tracker.snapshot('meals');
    session.setHouseholdId('h2');
    expect(tracker.isStale('meals', loaded)).toBe(true);
    session.setHouseholdId('h1');
    advance(LIST_STALE_MS - 1);
    expect(tracker.isStale('meals', loaded)).toBe(false);
    advance(1);
    expect(tracker.isStale('meals', loaded)).toBe(true);
  });
});
