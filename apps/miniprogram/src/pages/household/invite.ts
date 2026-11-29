import type { HouseholdSummary, InvitePreview } from '@family-meal/shared';
import type { AppGlobal } from '../../app';

const app = () => getApp<AppGlobal>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Landing page of a shared invite card: preview whom the user joins, then confirm. */
Page({
  data: {
    token: '',
    loading: true,
    joining: false,
    error: '',
    preview: null as InvitePreview | null,
  },

  onLoad(options: Record<string, string | undefined>) {
    const token = options.token ? decodeURIComponent(options.token) : '';
    this.setData({ token });
    void this.load();
  },

  async load() {
    if (this.data.token === '') {
      this.setData({ loading: false, error: '邀请链接不完整' });
      return;
    }
    this.setData({ loading: true, error: '' });
    try {
      const preview = await app().api.request<InvitePreview>({ path: `/invites/${encodeURIComponent(this.data.token)}` });
      if (preview.isMember) {
        this.enter(preview.household.id);
        return;
      }
      this.setData({ preview });
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ loading: false });
    }
  },

  async join() {
    if (this.data.joining || this.data.preview === null) return;
    this.setData({ joining: true, error: '' });
    try {
      const household = await app().api.request<HouseholdSummary>({
        path: `/invites/${encodeURIComponent(this.data.token)}/join`,
        method: 'POST',
      });
      this.enter(household.id);
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ joining: false });
    }
  },

  enter(householdId: string) {
    app().session.setHouseholdId(householdId);
    wx.reLaunch({ url: '/pages/index/index' });
  },

  goHome() {
    wx.reLaunch({ url: '/pages/index/index' });
  },
});
