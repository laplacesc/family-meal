import type { NotificationType } from '@family-meal/shared';
import type { ApiClient } from '../../services/api';

export type Templates = Partial<Record<NotificationType, string>>;

export const memberTemplates = ['meal_claimed', 'meal_cancelled'] as const;
export const cookTemplates = ['meal_time_changed', 'meal_cancelled', 'meal_served'] as const;
export const orderTemplates = ['order_rejected', 'meal_time_changed', 'meal_served'] as const;

export async function loadTemplates(api: ApiClient): Promise<Templates> {
  try {
    return (await api.request<{ templates: Templates }>({ path: '/subscriptions/templates' })).templates;
  } catch {
    // Reminders are optional; the meal actions remain available even if templates cannot load.
    return {};
  }
}

/** Call from the tap handler before its first await. Grant reporting is independent of the meal write. */
export function promptSubscriptions(api: ApiClient, templates: Templates, types: readonly NotificationType[]): Promise<void> {
  const requested = new Map<string, NotificationType>();
  for (const type of types) {
    const id = templates[type];
    if (id && !requested.has(id)) requested.set(id, type);
    if (requested.size === 3) break;
  }
  if (requested.size === 0 || typeof wx.requestSubscribeMessage !== 'function') return Promise.resolve();
  return new Promise<void>(resolve => {
    wx.requestSubscribeMessage({
      tmplIds: [...requested.keys()],
      success(result) {
        const accepted = [...requested].filter(([id]) => result[id] === 'accept').map(([, type]) => type);
        if (accepted.length) {
          void api.request({ path: '/subscriptions', method: 'POST', data: { accepted } }).catch(() => {});
        }
        resolve();
      },
      fail() { resolve(); },
    });
  }).catch(() => {});
}
