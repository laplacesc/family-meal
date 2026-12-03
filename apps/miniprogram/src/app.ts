import { createApiClient, type ApiClient, type WxNetwork } from './services/api';
import { resolveApiTarget } from './services/base-url';
import { ChangeTracker } from './services/changes';
import { HouseholdCache } from './services/households';
import { SessionStore } from './services/session';
import { wakeServer } from './services/wake';

/**
 * State shared by every page, read with `getApp<AppGlobal>()`.
 * Each page is bundled separately, so module-level state is NOT shared between pages; this is.
 */
export interface AppGlobal {
  session: SessionStore;
  api: ApiClient;
  households: HouseholdCache;
  changes: ChangeTracker;
}

const target = () =>
  resolveApiTarget(wx.getAccountInfoSync().miniProgram.envVersion, {
    cloudEnv: __MP_CLOUD_ENV__,
    cloudService: __MP_CLOUD_SERVICE__,
    devApiBaseUrl: __MP_DEV_API_BASE_URL__,
  });

// Before any callContainer: the base library needs it once. `wx.cloud` is missing below base library 2.2.3.
if (wx.cloud) wx.cloud.init();

const network: WxNetwork = {
  request: options => wx.request(options),
  login: options => wx.login(options),
  callContainer: wx.cloud ? options => wx.cloud.callContainer(options) : undefined,
};

const session = new SessionStore(wx);
const api = createApiClient({ wx: network, session, target });

App<AppGlobal>({
  session,
  api,
  households: new HouseholdCache(api, session),
  changes: new ChangeTracker(session),
  onLaunch() {
    void wakeServer(api);
  },
});
