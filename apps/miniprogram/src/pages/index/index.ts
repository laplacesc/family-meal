import type {
  HomeSummaryResponse,
  HouseholdSummary,
  HouseholdMember,
  InvitePreview,
  UploadStatus,
  UserProfile,
} from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from '../../services/format';
import { uploadImage, watchImageCheck } from '../dish/upload';
import { daysTogether, presentHome, type HomeSummary } from './summary';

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
  /** Shown under the avatar while its verdict is pending or after it is blocked; '' when nothing to say. */
  avatarCheck: '' | 'checking' | 'blocked';
  nicknameDraft: string;
  householdName: string;
  households: HouseholdSummary[];
  current: HouseholdSummary | null;
  /** 「第 N 天」 beside the household name. */
  householdDays: number;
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
  /** Highlights for `summaryHouseholdId`; null while loading or after a failure. */
  summary: HomeSummary | null;
  summaryHouseholdId: string;
  summaryError: string;
}

Page({
  /** Bumped by every summary load; an answer commits only if no later load has started since. */
  summaryRequest: 0,
  /** Stops the avatar verdict poll; null when none runs. */
  stopAvatarCheck: null as (() => void) | null,
  unloaded: false,

  data: {
    loading: true,
    savingProfile: false,
    busy: null,
    error: '',
    profile: null,
    avatarPath: '',
    avatarCheck: '',
    nicknameDraft: '',
    householdName: '',
    households: [],
    current: null,
    householdDays: 0,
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
    summary: null,
    summaryHouseholdId: '',
    summaryError: '',
  } as PageData,

  onLoad() {
    this.unloaded = false;
    void this.loadAll();
  },

  onUnload() {
    this.unloaded = true;
    this.stopAvatarCheck?.();
    this.stopAvatarCheck = null;
  },

  onShow() {
    // Roles and membership can change on another device; the next page should not trust the cache.
    app().households.invalidate();
    // Members can change in another page; keep the roster fresh without a full-screen reload.
    if (app().session.token !== null && this.data.current !== null) {
      void this.loadMembers(this.data.current.id);
      void this.loadSummary(this.data.current);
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
      householdDays: current ? daysTogether(current.createdAt, current.timezone) : 0,
    });
    // The summary is extra; it starts with the members but never holds the full-screen load.
    void this.loadSummary(current);
    await this.loadMembers(current?.id ?? null);
  },

  /**
   * One bounded `GET /meals/home` for the session's household (callers point the session at `household` first).
   * Each load takes a fresh request id; an answer commits only if it is still the latest load (same household
   * refreshed, A→B→A) and the page and session still show the household it was fetched for.
   */
  async loadSummary(household: HouseholdSummary | null) {
    this.summaryRequest += 1;
    const request = this.summaryRequest;
    const stale = () =>
      request !== this.summaryRequest || this.data.current?.id !== household?.id || app().session.householdId !== household?.id;
    if (household === null) {
      this.setData({ summary: null, summaryHouseholdId: '', summaryError: '' });
      return;
    }
    if (this.data.summaryHouseholdId !== household.id) {
      this.setData({ summary: null, summaryHouseholdId: household.id, summaryError: '' });
    }
    // `X-Household-Id` is read from the session when the request is sent; never ask for another household's summary.
    if (stale()) return;
    try {
      const body = await app().api.request<HomeSummaryResponse>({ path: '/meals/home' });
      if (stale()) return;
      this.setData({ summary: presentHome(body, household.timezone), summaryError: '' });
    } catch (error) {
      if (stale()) return;
      this.setData({ summary: null, summaryError: errorMessage(error, '餐次摘要加载失败') });
    }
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
      const uploaded = patch.avatarPath === undefined ? undefined : await uploadImage(patch.avatarPath, 'avatar');
      if (this.unloaded) return;
      const nickname = patch.nickname ?? (this.data.profile?.nickname ?? undefined);
      const body: Record<string, unknown> = {};
      if (nickname !== undefined && nickname !== '') body.nickname = nickname;
      if (uploaded !== undefined) body.avatarImageId = uploaded.imageId;
      const profile = await app().api.request<UserProfile>({ path: '/me', method: 'PUT', data: body });
      if (this.unloaded) return;
      this.setData({
        profile,
        selfId: profile.id,
        nicknameDraft: profile.nickname ?? '',
        avatarPath: profile.avatarUrl ?? '',
      });
      if (uploaded !== undefined) this.watchAvatar(uploaded);
    } catch (error) {
      if (this.unloaded) return;
      // Restore the last saved avatar when upload or profile update fails.
      this.setData({ avatarPath: this.data.profile?.avatarUrl ?? '', error: errorMessage(error) });
    } finally {
      if (!this.unloaded) this.setData({ savingProfile: false });
    }
  },

  /** Shows the new avatar's check state and, while it is pending, polls until the verdict arrives. */
  watchAvatar(uploaded: UploadStatus) {
    this.stopAvatarCheck?.();
    this.stopAvatarCheck = null;
    this.setData({ avatarCheck: uploaded.status === 'checking' || uploaded.status === 'blocked' ? uploaded.status : '' });
    if (uploaded.status !== 'checking') return;
    this.stopAvatarCheck = watchImageCheck(
      uploaded.imageId,
      (status) => {
        this.stopAvatarCheck = null;
        const profile = this.data.profile;
        this.setData({
          avatarPath: status.url ?? '',
          avatarCheck: status.status === 'blocked' ? 'blocked' : '',
          ...(profile && { profile: { ...profile, avatarUrl: status.url } }),
        });
      },
      () => {
        this.stopAvatarCheck = null;
        wx.showToast({ title: '检测较慢，保存后通过即自动发布', icon: 'none' });
      },
    );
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
      this.setData({ current: target, householdDays: daysTogether(target.createdAt, target.timezone), householdIndex: index, inviteToken: '' });
      void this.loadSummary(target);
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

  openMeal(event: WechatMiniprogram.BaseEvent) {
    const id = datasetId(event);
    const current = this.data.current;
    if (id === undefined || current === null) return;
    wx.navigateTo({ url: `/pages/meal/detail?id=${encodeURIComponent(id)}&householdId=${encodeURIComponent(current.id)}` });
  },
});
