import type { ApiClient } from './api';
import { NetworkError } from './api';

/**
 * Called once when the mini program launches (design D7, D12). The server and its database sleep while nobody uses
 * the app, so this wakes both before the first page needs them, then asks the server to catch up on the work that
 * waited for a visitor: expiring meals, sending notifications, rechecking images.
 *
 * Never throws: a failure here only means that work waits for the next launch.
 */
export async function wakeServer(api: ApiClient): Promise<void> {
  try {
    await warm(api);
    await api.request({ path: '/internal/tick', method: 'POST' });
  } catch {
    // The next launch tries again; pages report their own request failures.
  }
}

/** `/healthz/db` once, and once more if the first try ran into a cold start; failing twice gives up. */
async function warm(api: ApiClient): Promise<void> {
  try {
    await api.request({ path: '/healthz/db', auth: false });
  } catch (error) {
    if (!(error instanceof NetworkError)) throw error;
    await api.request({ path: '/healthz/db', auth: false });
  }
}
