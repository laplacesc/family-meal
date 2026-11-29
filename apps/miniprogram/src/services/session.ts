/** The subset of `wx` storage APIs the session needs; injected so tests can supply a fake. */
export interface WxStorage {
  getStorageSync(key: string): unknown;
  setStorageSync(key: string, data: string): void;
  removeStorageSync(key: string): void;
}

const TOKEN_KEY = 'session.token';
const HOUSEHOLD_KEY = 'session.householdId';

/**
 * Login token and current household, persisted to wx storage.
 * One instance is created in app.ts and shared through the App instance (see app-context.ts).
 */
export class SessionStore {
  private readonly storage: WxStorage;
  private currentToken: string | null;
  private currentHouseholdId: string | null;

  constructor(storage: WxStorage) {
    this.storage = storage;
    this.currentToken = readString(storage, TOKEN_KEY);
    this.currentHouseholdId = readString(storage, HOUSEHOLD_KEY);
  }

  get token(): string | null {
    return this.currentToken;
  }

  get householdId(): string | null {
    return this.currentHouseholdId;
  }

  setToken(token: string | null): void {
    this.currentToken = token;
    persist(this.storage, TOKEN_KEY, token);
  }

  setHouseholdId(householdId: string | null): void {
    this.currentHouseholdId = householdId;
    persist(this.storage, HOUSEHOLD_KEY, householdId);
  }
}

function readString(storage: WxStorage, key: string): string | null {
  const value = storage.getStorageSync(key);
  return typeof value === 'string' && value !== '' ? value : null;
}

function persist(storage: WxStorage, key: string, value: string | null): void {
  if (value === null) {
    storage.removeStorageSync(key);
  } else {
    storage.setStorageSync(key, value);
  }
}
