import type { DishContent, DishDetail, DishImage } from '@family-meal/shared';
import { DISH_INGREDIENTS_MAX, DISH_MAX_IMAGES, DISH_STEPS_MAX } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import { errorMessage } from './model';
import { chooseImages, uploadImage } from './upload';

type ImageState = 'uploading' | 'checking' | 'pass' | 'blocked';

interface DraftImage {
  key: string;
  imageId: string | null;
  state: ImageState;
  url: string | null;
}

interface IngredientRow {
  key: string;
  name: string;
  quantity: string;
  unit: string;
}

interface StepRow {
  key: string;
  text: string;
  imageId: string | null;
  imageState: 'none' | ImageState;
  imageUrl: string | null;
}

type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;
type InputEvent = WechatMiniprogram.Input<Record<string, unknown>, Record<string, string>>;

let seq = 0;
function key(): string {
  seq += 1;
  return `k${seq}`;
}

Page({
  data: {
    loading: true,
    ready: false,
    allow: false,
    error: '',
    editing: false,
    id: '',
    saving: false,
    name: '',
    description: '',
    gallery: [] as DraftImage[],
    ingredients: [] as IngredientRow[],
    steps: [] as StepRow[],
    canAddImage: true,
    canAddIngredient: true,
    canAddStep: true,
  },

  onLoad(options: Record<string, string | undefined>) {
    const id = options.id?.trim() ?? '';
    if (id) {
      this.setData({ id, editing: true });
      wx.setNavigationBarTitle({ title: '编辑菜品' });
    }
    void this.load();
  },

  onRetry() {
    void this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const api = getApp<AppGlobal>().api;
      const householdId = getApp<AppGlobal>().session.householdId;
      const households = await api.request<{ households: Array<{ id: string; isCook: boolean }> }>({
        path: '/households',
      });
      const isCook = households.households.find((household) => household.id === householdId)?.isCook ?? false;
      if (!isCook) {
        this.setData({ loading: false, ready: false, allow: false, error: '开启厨师身份后才能发布或编辑菜品' });
        return;
      }
      if (this.data.editing) {
        const detail = await api.request<DishDetail>({ path: `/dishes/${this.data.id}` });
        this.populate(detail);
      }
      this.setData({ loading: false, ready: true, allow: true });
      this.refreshCounts();
    } catch (error) {
      this.setData({ loading: false, ready: false, allow: true, error: errorMessage(error) });
    }
  },

  populate(detail: DishDetail) {
    const content: DishContent | null = detail.draft ?? detail.published;
    if (!content) throw new Error('菜品不存在或不可见');
    this.setData({
      name: content.name,
      description: content.description,
      gallery: content.images.map((image) => this.fromServerImage(image)),
      ingredients: content.ingredients.map((ingredient) => ({
        key: key(),
        name: ingredient.name,
        quantity: ingredient.quantity ?? '',
        unit: ingredient.unit ?? '',
      })),
      steps: content.steps.map((step) => ({
        key: key(),
        text: step.text,
        imageId: step.image?.id ?? null,
        imageState: step.image?.status ?? 'none',
        imageUrl: step.image?.url ?? null,
      })),
    });
  },

  fromServerImage(image: DishImage): DraftImage {
    return { key: key(), imageId: image.id, state: image.status, url: image.url };
  },

  refreshCounts() {
    this.setData({
      canAddImage: this.data.gallery.length < DISH_MAX_IMAGES,
      canAddIngredient: this.data.ingredients.length < DISH_INGREDIENTS_MAX,
      canAddStep: this.data.steps.length < DISH_STEPS_MAX,
    });
  },

  onNameInput(event: InputEvent) {
    this.setData({ name: event.detail.value });
  },

  onDescriptionInput(event: InputEvent) {
    this.setData({ description: event.detail.value });
  },

  async onAddImages() {
    const room = DISH_MAX_IMAGES - this.data.gallery.length;
    if (room <= 0) return;
    try {
      const files = await chooseImages(room);
      const additions = files.map((file) => ({ key: key(), imageId: null, state: 'uploading', url: file }) as DraftImage);
      if (additions.length === 0) return;
      this.setData({ gallery: [...this.data.gallery, ...additions] });
      this.refreshCounts();
      additions.forEach((addition) => void this.uploadGalleryImage(addition.key));
    } catch (error) {
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    }
  },

  async uploadGalleryImage(imageKey: string) {
    const draft = this.data.gallery.find((image) => image.key === imageKey);
    if (!draft || draft.url === null) return;
    try {
      const status = await uploadImage(draft.url, 'dish');
      this.setData({
        gallery: this.data.gallery.map((image) =>
          image.key === imageKey
            ? { ...image, imageId: status.imageId, state: status.status, url: status.url }
            : image,
        ),
      });
    } catch (error) {
      this.setData({ gallery: this.data.gallery.filter((image) => image.key !== imageKey) });
      this.refreshCounts();
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    }
  },

  onRemoveImage(event: TapEvent) {
    const imageKey = event.currentTarget.dataset.key;
    if (!imageKey) return;
    this.setData({ gallery: this.data.gallery.filter((image) => image.key !== imageKey) });
    this.refreshCounts();
  },

  onMoveImage(event: TapEvent) {
    const imageKey = event.currentTarget.dataset.key;
    const dir = event.currentTarget.dataset.dir;
    if (!imageKey) return;
    this.setData({ gallery: this.move(this.data.gallery, imageKey, dir) });
  },

  onAddIngredient() {
    if (this.data.ingredients.length >= DISH_INGREDIENTS_MAX) return;
    this.setData({
      ingredients: [...this.data.ingredients, { key: key(), name: '', quantity: '', unit: '' }],
    });
    this.refreshCounts();
  },

  onIngredientInput(event: InputEvent) {
    const rowKey = event.currentTarget.dataset.key;
    const field = event.currentTarget.dataset.field as 'name' | 'quantity' | 'unit' | undefined;
    if (!rowKey || !field) return;
    this.setData({
      ingredients: this.data.ingredients.map((row) =>
        row.key === rowKey ? { ...row, [field]: event.detail.value } : row,
      ),
    });
  },

  onRemoveIngredient(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    if (!rowKey) return;
    this.setData({ ingredients: this.data.ingredients.filter((row) => row.key !== rowKey) });
    this.refreshCounts();
  },

  onMoveIngredient(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    const dir = event.currentTarget.dataset.dir;
    if (!rowKey) return;
    this.setData({ ingredients: this.move(this.data.ingredients, rowKey, dir) });
  },

  onAddStep() {
    if (this.data.steps.length >= DISH_STEPS_MAX) return;
    this.setData({
      steps: [...this.data.steps, { key: key(), text: '', imageId: null, imageState: 'none', imageUrl: null }],
    });
    this.refreshCounts();
  },

  onStepInput(event: InputEvent) {
    const rowKey = event.currentTarget.dataset.key;
    if (!rowKey) return;
    this.setData({ steps: this.data.steps.map((row) => (row.key === rowKey ? { ...row, text: event.detail.value } : row)) });
  },

  onRemoveStep(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    if (!rowKey) return;
    this.setData({ steps: this.data.steps.filter((row) => row.key !== rowKey) });
    this.refreshCounts();
  },

  onMoveStep(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    const dir = event.currentTarget.dataset.dir;
    if (!rowKey) return;
    this.setData({ steps: this.move(this.data.steps, rowKey, dir) });
  },

  async onAddStepImage(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    if (!rowKey) return;
    await this.chooseStepImage(rowKey);
  },

  async chooseStepImage(rowKey: string) {
    try {
      const files = await chooseImages(1);
      const file = files[0];
      if (!file) return;
      this.setData({
        steps: this.data.steps.map((row) =>
          row.key === rowKey ? { ...row, imageId: null, imageState: 'uploading', imageUrl: file } : row,
        ),
      });
      const status = await uploadImage(file, 'dish');
      this.setData({
        steps: this.data.steps.map((row) =>
          row.key === rowKey
            ? { ...row, imageId: status.imageId, imageState: status.status, imageUrl: status.url }
            : row,
        ),
      });
    } catch (error) {
      this.setData({
        steps: this.data.steps.map((row) =>
          row.key === rowKey && row.imageState === 'uploading'
            ? { ...row, imageId: null, imageState: 'none', imageUrl: null }
            : row,
        ),
      });
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    }
  },

  onRemoveStepImage(event: TapEvent) {
    const rowKey = event.currentTarget.dataset.key;
    if (!rowKey) return;
    this.setData({
      steps: this.data.steps.map((row) =>
        row.key === rowKey ? { ...row, imageId: null, imageState: 'none', imageUrl: null } : row,
      ),
    });
  },

  move<T extends { key: string }>(rows: T[], rowKey: string, dir: string | undefined): T[] {
    const index = rows.findIndex((row) => row.key === rowKey);
    if (index < 0) return rows;
    const target = dir === 'prev' ? index - 1 : index + 1;
    if (target < 0 || target >= rows.length) return rows;
    const next = [...rows];
    [next[index], next[target]] = [next[target]!, next[index]!];
    return next;
  },

  onSubmit() {
    if (this.data.saving) return;
    if (!this.data.name.trim()) {
      wx.showToast({ title: '请填写菜名', icon: 'none' });
      return;
    }
    if (this.data.gallery.some((image) => image.state === 'uploading')) {
      wx.showToast({ title: '图片上传中，请稍候', icon: 'none' });
      return;
    }
    if (this.data.steps.some((step) => step.imageState === 'uploading')) {
      wx.showToast({ title: '步骤图片上传中，请稍候', icon: 'none' });
      return;
    }
    void this.submit();
  },

  async submit() {
    this.setData({ saving: true });
    try {
      const body = this.buildBody();
      const api = getApp<AppGlobal>().api;
      const detail = this.data.editing
        ? await api.request<DishDetail>({ path: `/dishes/${this.data.id}`, method: 'PUT', data: body })
        : await api.request<DishDetail>({ path: '/dishes', method: 'POST', data: body });
      wx.showToast({ title: '已提交审核', icon: 'success' });
      wx.redirectTo({ url: `/pages/dish/detail?id=${encodeURIComponent(detail.id)}` });
    } catch (error) {
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    } finally {
      this.setData({ saving: false });
    }
  },

  buildBody() {
    const ingredients = this.data.ingredients
      .map((row) => {
        const entry: { name: string; quantity?: string; unit?: string } = { name: row.name.trim() };
        const quantity = row.quantity.trim();
        const unit = row.unit.trim();
        if (quantity) entry.quantity = quantity;
        if (unit) entry.unit = unit;
        return entry;
      })
      .filter((entry) => entry.name !== '');
    const steps = this.data.steps
      .map((row) => {
        const entry: { text: string; imageId?: string } = { text: row.text.trim() };
        if (row.imageId) entry.imageId = row.imageId;
        return entry;
      })
      .filter((entry) => entry.text !== '');
    const imageIds = this.data.gallery.map((image) => image.imageId).filter((id): id is string => id !== null);
    return {
      name: this.data.name.trim(),
      description: this.data.description.trim(),
      imageIds,
      ingredients,
      steps,
    };
  },
});
