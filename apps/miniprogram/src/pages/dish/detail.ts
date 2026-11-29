import { ingredientAmount } from '@family-meal/shared';
import type { DishDetail, Review } from '@family-meal/shared';
import type { AppGlobal } from '../../app';
import {
  DISH_STATUS_TEXT,
  errorMessage,
  formatDate,
  formatSlot,
  ratingText,
  revisionStatusText,
  stars,
} from './model';

interface GalleryImage {
  id: string;
  url: string | null;
}

interface IngredientView {
  key: string;
  name: string;
  amount: string;
}

interface StepView {
  key: string;
  text: string;
  imageUrl: string | null;
}
interface ReviewView {
  key: string;
  author: string;
  starsText: string;
  text: string;
  meal: string;
}


type TapEvent = WechatMiniprogram.BaseEvent<Record<string, unknown>, Record<string, string>>;

let seq = 0;
function key(): string {
  seq += 1;
  return `k${seq}`;
}

function badgeFor(detail: DishDetail): string {
  if (detail.status === 'listed' && detail.draft) return revisionStatusText(detail.draft.status);
  return detail.status === 'listed' ? '' : DISH_STATUS_TEXT[detail.status];
}

Page({
  data: {
    loading: true,
    ready: false,
    error: '',
    id: '',
    isCook: false,
    badge: '',
    name: '',
    description: '',
    gallery: [] as GalleryImage[],
    ingredients: [] as IngredientView[],
    steps: [] as StepView[],
    rating: '',
    reviews: [] as ReviewView[],
    listing: 'listed' as 'listed' | 'unlisted',
    listingBusy: false,
  },

  onLoad(options: Record<string, string | undefined>) {
    const id = options.id?.trim() ?? '';
    if (!id) {
      this.setData({ loading: false, ready: false, error: '缺少菜品编号' });
      return;
    }
    this.setData({ id });
    void this.load();
  },

  onPullDownRefresh() {
    void this.load().finally(() => wx.stopPullDownRefresh());
  },

  onRetry() {
    void this.load();
  },

  async load() {
    this.setData({ loading: true, error: '' });
    try {
      const api = getApp<AppGlobal>().api;
      const householdId = getApp<AppGlobal>().session.householdId;
      const [households, detail, reviews] = await Promise.all([
        api.request<{ households: Array<{ id: string; isCook: boolean }> }>({ path: '/households' }),
        api.request<DishDetail>({ path: `/dishes/${this.data.id}` }),
        api.request<{ reviews: Review[] }>({ path: `/dishes/${this.data.id}/reviews` }),
      ]);
      const isCook = households.households.find((household) => household.id === householdId)?.isCook ?? false;
      this.applyDetail(detail, reviews.reviews, isCook);
    } catch (error) {
      this.setData({ loading: false, ready: false, error: errorMessage(error) });
    }
  },

  applyDetail(detail: DishDetail, reviews: Review[], isCook: boolean) {
    const content = isCook ? (detail.draft ?? detail.published) : detail.published;
    if (!content) {
      this.setData({ loading: false, ready: false, error: '菜品不存在或不可见' });
      return;
    }
    this.setData({
      loading: false,
      ready: true,
      isCook,
      badge: badgeFor(detail),
      name: content.name,
      description: content.description,
      gallery: content.images.map((image) => ({ id: image.id, url: image.url })),
      ingredients: content.ingredients.map((ingredient) => ({
        key: key(),
        name: ingredient.name,
        amount: ingredientAmount(ingredient),
      })),
      steps: content.steps.map((step) => ({
        key: key(),
        text: step.text,
        imageUrl: step.image?.url ?? null,
      })),
      rating: ratingText(detail.rating),
      reviews: reviews.map((review) => this.toReview(review)),
      listing: detail.status === 'unlisted' ? 'unlisted' : 'listed',
    });
  },

  toReview(review: Review): ReviewView {
    return {
      key: review.id,
      author: review.author.nickname ?? '家人',
      starsText: stars(review.rating),
      text: review.text ?? '',
      meal: `${formatDate(review.meal.date)} ${formatSlot(review.meal.slot)}`,
    };
  },

  onPreviewImage(event: TapEvent) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    const urls = this.data.gallery.map((image) => image.url).filter((item): item is string => item !== null);
    wx.previewImage({ current: url, urls });
  },

  onPreviewStepImage(event: TapEvent) {
    const url = event.currentTarget.dataset.url;
    if (!url) return;
    wx.previewImage({ current: url, urls: [url] });
  },

  onEdit() {
    wx.navigateTo({ url: `/pages/dish/edit?id=${encodeURIComponent(this.data.id)}` });
  },

  onToggleListing() {
    const next: 'listed' | 'unlisted' = this.data.listing === 'listed' ? 'unlisted' : 'listed';
    wx.showModal({
      title: next === 'unlisted' ? '下架这道菜？' : '重新上架这道菜？',
      content: next === 'unlisted'
        ? '下架后成员将无法点单，历史订单不受影响。'
        : '上架后成员即可看到并点单。',
      success: (result) => {
        if (result.confirm) void this.saveListing(next);
      },
    });
  },

  async saveListing(listing: 'listed' | 'unlisted') {
    this.setData({ listingBusy: true });
    try {
      const detail = await getApp<AppGlobal>().api.request<DishDetail>({
        path: `/dishes/${this.data.id}/listing`,
        method: 'PUT',
        data: { listing },
      });
      this.setData({
        badge: badgeFor(detail),
        listing: detail.status === 'unlisted' ? 'unlisted' : 'listed',
      });
      wx.showToast({ title: listing === 'unlisted' ? '已下架' : '已上架', icon: 'success' });
    } catch (error) {
      wx.showToast({ title: errorMessage(error), icon: 'none' });
    } finally {
      this.setData({ listingBusy: false });
    }
  },
});
