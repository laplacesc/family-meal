import type {
  HouseholdSummary,
  HouseholdMember,
  InvitePreview,
  UserProfile,
} from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { uploadImage } from '../dish/upload';

const app = () => getApp<AppGlobal>();

function datasetId(event: WechatMiniprogram.BaseEvent): string | undefined {
  const { id } = event.currentTarget.dataset;
  return typeof id === 'string' && id !== '' ? id : undefined;
}



type Busy =
  | 'login'
  | 'profile'
  | 'create'
  | 'join'
  | 'switch'
  | 'invite'
  | 'leave'
  | null;

/** `bind:chooseavatar` detail; not yet in the pinned miniprogram-api-typings. */
interface ChooseAvatarEvent {
  detail: { avatarUrl: string };
}

/** A non-empty error string stands in for the truthy flags; `''` means clear. */
interface PageData {
  loading: boolean;
  savingProfile: boolean;
  busy: Busy;
  error: string;
  profile: UserProfile | null;
  avatarPath: string;
  nicknameDraft: string;
  householdName: string;
  households: HouseholdSummary[];
  current: HouseholdSummary | null;
  householdIndex: number;
  householdNames: string[];
  members: HouseholdMember[];
  cookBusyUserId: string;
  inviteToken: string;
  sharing: boolean;
  inviteCode: string;
  /** Token the shown preview was fetched with; joining uses exactly this one. */
  previewToken: string;
  invitePreview: InvitePreview | null;
  selfId: string;
}

Page({
  data: {
    loading: true,
    savingProfile: false,
    busy: null,
    error: '',
    profile: null,
    avatarPath: '',
    nicknameDraft: '',
    householdName: '',
    households: [],
    current: null,
    householdIndex: 0,
    householdNames: [],
    members: [],
    cookBusyUserId: '',
    inviteToken: '',
    sharing: false,
    inviteCode: '',
    previewToken: '',
    invitePreview: null,
    selfId: '',
  } as PageData,

  onLoad() {
    void this.loadAll();
  },

  onShow() {
    // Roles and membership can change on another device; the next page should not trust the cache.
    app().households.invalidate();
    // Members can change in another page; keep the roster fresh without a full-screen reload.
    if (app().session.token !== null && this.data.current !== null) {
      void this.loadMembers(this.data.current.id);
    }
  },

  onPullDownRefresh() {
    void this.loadAll().finally(() => wx.stopPullDownRefresh());
  },

  /** The invite the user just shared carries its own card; leave it for the member accepting it. */
  onShareAppMessage() {
    const current = this.data.current;
    if (current === null) {
      return { title: '家常饭 · 一家人的点菜单', path: '/pages/index/index' };
    }
    const title = `来「${current.name}」一起点菜`;
    const card = (token: string) => ({ title, path: `/pages/household/invite?token=${encodeURIComponent(token)}` });
    if (this.data.inviteToken) return card(this.data.inviteToken);
    return {
      title,
      path: '/pages/index/index',
      promise: this.prepareInvite().then((token: string | null | undefined) => (token ? card(token) : { title, path: '/pages/index/index' })),
    };
  },

  // ── boot ──────────────────────────────────────────────────────────────────

  async loadAll() {
    this.setData({ loading: true, error: '' });
    const api = app().api;
    try {
      if (app().session.token === null) {
        await api.login();
      }
      await this.loadProfile();
      await this.loadHouseholds();
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ loading: false });
    }
  },

  async loadProfile() {
    const body = await app().api.request<UserProfile>({ path: '/me' });
    this.setData({
      profile: body,
      selfId: body.id,
      nicknameDraft: body.nickname ?? '',
      avatarPath: body.avatarUrl ?? '',
    });
  },

  /** After login, `/households` is the only source of truth for what the user belongs to. */
  async loadHouseholds() {
    app().households.invalidate();
    const households = await app().households.list();
    const persisted = app().session.householdId;
    const current = households.find((h) => h.id === persisted) ?? households[0] ?? null;
    if (persisted === null || (current !== null && current.id !== persisted)) {
      app().session.setHouseholdId(current?.id ?? null);
    }
    this.setData({
      households,
      householdNames: households.map((h) => h.name),
      householdIndex: current ? households.findIndex((h) => h.id === current.id) : 0,
      current,
    });
    await this.loadMembers(current?.id ?? null);
  },

  async loadMembers(householdId: string | null) {
    if (householdId === null) {
      this.setData({ members: [] });
      return;
    }
    const { members } = await app().api.request<{ members: HouseholdMember[] }>({
      path: `/households/${householdId}/members`,
    });
    this.setData({ members });
  },

  // ── profile ───────────────────────────────────────────────────────────────

  onAvatar(event: ChooseAvatarEvent) {
    this.setData({ avatarPath: event.detail.avatarUrl });
    void this.saveProfile({ avatarPath: event.detail.avatarUrl });
  },

  onNicknameInput(event: WechatMiniprogram.Input) {
    this.setData({ nicknameDraft: event.detail.value });
  },

  saveProfileButton() {
    void this.saveProfile({ nickname: this.data.nicknameDraft.trim() });
  },

  /** `avatar` uploads a fresh image first; a text-only update skips the storage round-trip. */
  async saveProfile(patch: { nickname?: string; avatarPath?: string }) {
    this.setData({ savingProfile: true, error: '' });
    try {
      let avatarImageId: string | undefined;
      if (patch.avatarPath !== undefined) {
        const completed = await uploadImage(patch.avatarPath, 'avatar');
        avatarImageId = completed.imageId;
      }
      const nickname = patch.nickname ?? (this.data.profile?.nickname ?? undefined);
      const body: Record<string, unknown> = {};
      if (nickname !== undefined && nickname !== '') body.nickname = nickname;
      if (avatarImageId !== undefined) body.avatarImageId = avatarImageId;
      const profile = await app().api.request<UserProfile>({ path: '/me', method: 'PUT', data: body });
      this.setData({
        profile,
        selfId: profile.id,
        nicknameDraft: profile.nickname ?? '',
        avatarPath: profile.avatarUrl ?? '',
      });
    } catch (error) {
      // A blocked avatar keeps the previous (safe) one, so fall back to it in the UI too.
      this.setData({ avatarPath: this.data.profile?.avatarUrl ?? '', error: errorMessage(error) });
    } finally {
      this.setData({ savingProfile: false });
    }
  },

  // ── household ─────────────────────────────────────────────────────────────

  onHouseholdNameInput(event: WechatMiniprogram.Input) {
    this.setData({ householdName: event.detail.value });
  },

  createHousehold() {
    const name = this.data.householdName.trim();
    if (name === '') {
      this.setData({ error: '先给家起个名字' });
      return;
    }
    if ((this.data.profile?.nickname ?? '') === '') {
      this.setData({ error: '先在上方设置昵称，家人才能认出你' });
      return;
    }
    void this.doCreate(name);
  },

  async doCreate(name: string) {
    this.setData({ busy: 'create', error: '' });
    try {
      const created = await app().api.request<HouseholdSummary>({
        path: '/households',
        method: 'POST',
        data: { name },
      });
      app().session.setHouseholdId(created.id);
      this.setData({ householdName: '' });
      await this.loadHouseholds();
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ busy: null });
    }
  },

  async switchHousehold(event: WechatMiniprogram.PickerChange) {
    const index = Number(event.detail.value);
    const target = this.data.households[index];
    if (target === undefined || target.id === this.data.current?.id) return;
    this.setData({ busy: 'switch', error: '' });
    try {
      app().session.setHouseholdId(target.id);
      this.setData({ current: target, householdIndex: index, inviteToken: '' });
      await this.loadMembers(target.id);
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ busy: null });
    }
  },

  // ── cook toggle ───────────────────────────────────────────────────────────

  async toggleCook(event: WechatMiniprogram.SwitchChange) {
    const userId = datasetId(event);
    if (userId === undefined) return;
    const next = event.detail.value;
    this.setData({ cookBusyUserId: userId, error: '' });
    try {
      await app().api.request<{ isCook: boolean }>({
        path: `/households/${this.data.current!.id}/cook`,
        method: 'PUT',
        data: { isCook: next },
      });
      app().households.invalidate();
      const current = this.data.current!;
      this.setData({
        members: this.data.members.map((m) => (m.userId === userId ? { ...m, isCook: next } : m)),
        current: userId === this.data.profile?.id ? { ...current, isCook: next } : current,
      });
    } catch (error) {
      // The switch flipped itself on tap. Rendering the same `checked` again is not a change the view
      // would apply, so sync the data to the tapped value first, then set it back.
      const flip = (isCook: boolean) => this.data.members.map((m) => (m.userId === userId ? { ...m, isCook } : m));
      this.setData({ members: flip(next) });
      this.setData({ members: flip(!next), error: errorMessage(error) });
    } finally {
      this.setData({ cookBusyUserId: '' });
    }
  },

  // ── invite ────────────────────────────────────────────────────────────────

  /** Generates a token for the share button, then reveals the card with a copyable token. */
  async prepareInvite() {
    const current = this.data.current;
    if (current === null) return;
    this.setData({ sharing: true, error: '' });
    try {
      const { token } = await app().api.request<{ token: string }>({
        path: `/households/${current.id}/invites`,
        method: 'POST',
      });
      this.setData({ inviteToken: token, sharing: false });
      return token;
    } catch (error) {
      this.setData({ sharing: false, error: errorMessage(error) });
      return null;
    }
  },

  copyInvite() {
    wx.setClipboardData({
      data: this.data.inviteToken,
      // Includes refusing the privacy prompt; the token stays selectable on screen.
      fail: () => this.setData({ error: '复制失败，请长按邀请码手动复制' }),
    });
  },

  onInviteCodeInput(event: WechatMiniprogram.Input) {
    this.setData({ inviteCode: event.detail.value.trim() });
  },

  /** Open the typed invite code as a share card. */
  lookupInvite() {
    const token = this.data.inviteCode.trim();
    if (token === '') {
      this.setData({ error: '请输入邀请码' });
      return;
    }
    void this.previewInvite(token);
  },

  /** Resolve a typed or scanned token into a share card showing whom the user is joining. */
  async previewInvite(token: string) {
    this.setData({ busy: 'join', error: '' });
    try {
      const preview = await app().api.request<InvitePreview>({ path: `/invites/${encodeURIComponent(token)}` });
      if (preview.isMember) {
        await this.enterHousehold(preview.household.id);
      } else {
        this.setData({ invitePreview: preview, previewToken: token });
      }
    } catch (error) {
      // Unknown, expired and closed-household invites all surface as 404 in the shared contract.
      this.setData({ inviteCode: '', previewToken: '', invitePreview: null, error: errorMessage(error) });
    } finally {
      this.setData({ busy: null });
    }
  },

  async joinInvite() {
    const preview = this.data.invitePreview;
    const token = this.data.previewToken;
    if (preview === null || token === '') return;
    this.setData({ busy: 'join', error: '' });
    try {
      await app().api.request<HouseholdSummary>({
        path: `/invites/${encodeURIComponent(token)}/join`,
        method: 'POST',
      });
      await this.enterHousehold(preview.household.id);
    } catch (error) {
      this.setData({ invitePreview: null, previewToken: '', inviteCode: '', error: errorMessage(error) });
    } finally {
      this.setData({ busy: null });
    }
  },

  dismissInvite() {
    this.setData({ invitePreview: null, previewToken: '', inviteCode: '' });
  },

  async enterHousehold(householdId: string) {
    app().session.setHouseholdId(householdId);
    this.setData({ invitePreview: null, previewToken: '', inviteCode: '', inviteToken: '' });
    await this.loadHouseholds();
  },

  // ── leave / remove ────────────────────────────────────────────────────────

  async leaveHousehold() {
    const current = this.data.current;
    if (current === null) return;
    const confirm = await this.confirm('离开这个家', current.isOwner
      ? '你是这个家的发起人。离开后，最早加入的家人会接替你；家里只剩你一人时，这个家将被解散。'
      : '离开后你将无法再看到这个家的点菜单。历史评价仍会保留。');
    if (!confirm) return;
    this.setData({ busy: 'leave', error: '' });
    try {
      await app().api.request({ path: `/households/${current.id}/members/${this.data.selfId}`, method: 'DELETE' });
      app().session.setHouseholdId(null);
      this.setData({ inviteToken: '' });
      await this.loadHouseholds();
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    } finally {
      this.setData({ busy: null });
    }
  },

  async removeMember(event: WechatMiniprogram.BaseEvent) {
    const current = this.data.current;
    const userId = datasetId(event);
    if (current === null || userId === undefined) return;
    const member = this.data.members.find((m) => m.userId === userId);
    const confirm = await this.confirm('移除成员', `把「${member?.nickname ?? '该成员'}」移出这个家？`);
    if (!confirm) return;
    this.setData({ error: '' });
    try {
      await app().api.request({ path: `/households/${current.id}/members/${userId}`, method: 'DELETE' });
      await this.loadMembers(current.id);
    } catch (error) {
      this.setData({ error: errorMessage(error) });
    }
  },

  confirm(title: string, content: string): Promise<boolean> {
    return new Promise((resolve) => {
      wx.showModal({
        title,
        content,
        confirmText: '确定',
        cancelText: '取消',
        success: (res) => resolve(res.confirm),
        fail: () => resolve(false),
      });
    });
  },

  // ── entry links ───────────────────────────────────────────────────────────

  goDishes() {
    wx.navigateTo({ url: '/pages/dish/list' });
  },

  goMeals() {
    wx.navigateTo({ url: '/pages/meal/list' });
  },
});
