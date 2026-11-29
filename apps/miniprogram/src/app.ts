import { createApiClient, type ApiClient } from './services/api';
import { resolveApiBaseUrl } from './services/base-url';
import { SessionStore } from './services/session';

/**
 * State shared by every page, read with `getApp<AppGlobal>()`.
 * Each page is bundled separately, so module-level state is NOT shared between pages; this is.
 */
export interface AppGlobal {
  session: SessionStore;
  api: ApiClient;
}

const session = new SessionStore(wx);
const api = createApiClient({
  wx,
  session,
  baseUrl: () =>
    resolveApiBaseUrl(wx.getAccountInfoSync().miniProgram.envVersion, {
      apiBaseUrl: __MP_API_BASE_URL__,
      devApiBaseUrl: __MP_DEV_API_BASE_URL__,
    }),
});

App<AppGlobal>({ session, api });
