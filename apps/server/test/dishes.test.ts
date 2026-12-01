import { createHash } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { DishDetail, DishListResponse, DishSummary, HouseholdSummary, InviteCreated, LoginResponse, UploadStatus, UploadTicket } from '@family-meal/shared';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app';
import { dishes, images } from '../src/db/schema';
import { IMAGE_RECHECK_MS, UNUSED_IMAGE_TTL_MS, deleteUnusedImages, recheckPendingImages } from '../src/dishes/images';
import { deriveDishStatus, registerDishRoutes } from '../src/dishes/routes';
import { registerWechatEvents } from '../src/dishes/wechat-events';
import { registerHouseholdRoutes } from '../src/households/routes';
import { FakeContentChecker, FakeObjectStorage, FakeWechatAuth } from './fixtures/providers';
import { testDb } from './fixtures/database';

const TOKEN = 'wechat-push-token';
const APPID = 'wx-test-app';
const { db } = testDb();

let app: FastifyInstance;
/** One per file: its trace ids restart per instance, while `images.trace_id` is unique across the file's schema. */
const checker = new FakeContentChecker();
let storage: FakeObjectStorage;
let clock: Date;

beforeEach(() => {
  checker.unavailable = false;
  storage = new FakeObjectStorage();
  clock = new Date('2026-03-01T08:00:00Z');
  app = buildApp();
  const access = registerHouseholdRoutes(app, {
    db,
    auth: new FakeWechatAuth(),
    checker,
    storage,
    now: () => clock,
    hasActiveMeals: async () => false,
  });
  registerDishRoutes(app, { db, storage, checker, access, now: () => clock });
  registerWechatEvents(app, { db, token: TOKEN, appid: APPID });
});
afterEach(() => app.close());

interface Caller {
  token: string;
  id: string;
}

async function login(code: string): Promise<Caller> {
  const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { code } });
  expect(res.statusCode).toBe(200);
  const body: LoginResponse = res.json();
  return { token: body.token, id: body.user.id };
}

const call = (who: Caller, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object, household?: string) =>
  app.inject({
    method,
    url,
    payload,
    headers: { authorization: `Bearer ${who.token}`, ...(household ? { 'x-household-id': household } : {}) },
  });

/** A household whose owner is on cook duty, plus one plain member. */
async function kitchen(suffix: string) {
  const cook = await login(`cook-${suffix}`);
  const member = await login(`member-${suffix}`);
  const created = await call(cook, 'POST', '/households', { name: '周家饭桌' });
  expect(created.statusCode).toBe(201);
  const household = created.json<HouseholdSummary>().id;
  const { token } = (await call(cook, 'POST', `/households/${household}/invites`, {}, household)).json<InviteCreated>();
  expect((await call(member, 'POST', `/invites/${token}/join`)).statusCode).toBe(200);
  expect((await call(cook, 'PUT', `/households/${household}/cook`, { isCook: true }, household)).statusCode).toBe(200);
  return { cook, member, household };
}

/** Requests a ticket and completes it; the image is then awaiting WeChat's verdict. */
async function uploadImage(who: Caller, household: string) {
  const ticket = await call(who, 'POST', '/uploads', { purpose: 'dish', contentType: 'image/jpeg' }, household);
  expect(ticket.statusCode).toBe(201);
  const { imageId } = ticket.json<UploadTicket>();
  const done = await call(who, 'POST', `/uploads/${imageId}/complete`);
  expect(done.statusCode, done.body).toBe(200);
  const traceId = checker.images.at(-1)!.traceId;
  return { imageId, traceId };
}

function signedQuery(token = TOKEN) {
  const timestamp = '1772352000';
  const nonce = 'nonce-1';
  const signature = createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest('hex');
  return `signature=${signature}&timestamp=${timestamp}&nonce=${nonce}`;
}

/** Delivers a media_check_async push the way WeChat does (JSON, plaintext mode). */
function pushVerdict(traceId: string, suggest: 'pass' | 'review' | 'risky', { query = signedQuery(), errcode = 0 } = {}) {
  return app.inject({
    method: 'POST',
    url: `/wechat/events?${query}`,
    payload: {
      ToUserName: 'gh_test',
      FromUserName: 'openid-cook',
      CreateTime: 1772352000,
      MsgType: 'event',
      Event: 'wxa_media_check',
      appid: APPID,
      trace_id: traceId,
      version: 2,
      detail: [{ strategy: 'content_model', errcode, suggest, label: suggest === 'pass' ? 100 : 20002, prob: 90 }],
      errcode,
      errmsg: errcode === 0 ? 'ok' : 'download error',
      result: { suggest, label: suggest === 'pass' ? 100 : 20002 },
    },
  });
}

async function pass(traceId: string) {
  const res = await pushVerdict(traceId, 'pass');
  expect(res.statusCode).toBe(200);
  expect(res.body).toBe('success');
}

const dishBody = (imageIds: string[], extra: object = {}) => ({
  name: '番茄炒蛋',
  description: '酸甜下饭',
  imageIds,
  ingredients: [{ name: '番茄', quantity: '2', unit: '个' }, { name: '盐' }],
  steps: [{ text: '炒蛋' }, { text: '下番茄' }],
  ...extra,
});

async function publish(who: Caller, household: string, imageIds: string[], extra: object = {}) {
  const res = await call(who, 'POST', '/dishes', dishBody(imageIds, extra), household);
  expect(res.statusCode).toBe(201);
  return res.json<DishDetail>();
}

const detail = (who: Caller, household: string, id: string) => call(who, 'GET', `/dishes/${id}`, undefined, household);
const list = async (who: Caller, household: string, q?: string) => {
  const res = await call(who, 'GET', `/dishes${q ? `?q=${encodeURIComponent(q)}` : ''}`, undefined, household);
  expect(res.statusCode).toBe(200);
  return res.json<{ dishes: DishSummary[] }>().dishes;
};

describe('image upload and WeChat verdicts (4.2)', () => {
  it('issues a direct-upload ticket and submits the completed upload once', async () => {
    const { cook, household } = await kitchen('ticket');
    const ticket = await call(cook, 'POST', '/uploads', { purpose: 'dish', contentType: 'image/png' }, household);
    expect(ticket.statusCode).toBe(201);
    const { imageId, upload } = ticket.json<UploadTicket>();
    expect(upload).toEqual({
      url: 'https://fake-bucket.cos.test',
      fields: { key: `households/${household}/dishes/${imageId}`, 'Content-Type': 'image/png' },
    });
    expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>()).toEqual({ imageId, status: 'uploading', url: null });

    const first = await call(cook, 'POST', `/uploads/${imageId}/complete`);
    expect(first.json<UploadStatus>()).toEqual({
      imageId,
      status: 'checking',
      url: `https://fake-bucket.cos.test/households/${household}/dishes/${imageId}?signed=1`,
    });
    const submitted = checker.images.length;
    expect((await call(cook, 'POST', `/uploads/${imageId}/complete`)).statusCode).toBe(200);
    expect(checker.images).toHaveLength(submitted);
    expect(checker.images.at(-1)).toEqual({
      openid: 'openid-cook-ticket',
      url: `https://fake-bucket.cos.test/households/${household}/dishes/${imageId}?signed=1`,
      scene: 3,
      traceId: expect.any(String),
    });
  });

  it('keeps uploads private to their uploader', async () => {
    const { cook, member, household } = await kitchen('private');
    const { imageId } = await uploadImage(cook, household);
    expect((await call(member, 'GET', `/uploads/${imageId}`)).statusCode).toBe(404);
    expect((await call(member, 'POST', `/uploads/${imageId}/complete`)).statusCode).toBe(404);
  });

  it('only cooks may request dish uploads', async () => {
    const { member, household } = await kitchen('upload-cook');
    const res = await call(member, 'POST', '/uploads', { purpose: 'dish', contentType: 'image/jpeg' }, household);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe(ERROR_CODES.FORBIDDEN);
  });

  it('records a pass verdict by trace_id', async () => {
    const { cook, household } = await kitchen('pass');
    const { imageId, traceId } = await uploadImage(cook, household);
    await pass(traceId);
    expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>().status).toBe('pass');
  });

  it('treats risky and review suggestions as blocked', async () => {
    const { cook, household } = await kitchen('risky');
    const risky = await uploadImage(cook, household);
    const review = await uploadImage(cook, household);
    expect((await pushVerdict(risky.traceId, 'risky')).statusCode).toBe(200);
    expect((await pushVerdict(review.traceId, 'review')).statusCode).toBe(200);
    for (const { imageId } of [risky, review]) {
      expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>().status).toBe('blocked');
    }
  });

  it('rejects pushes with a wrong or missing signature without changing anything', async () => {
    const { cook, household } = await kitchen('forged');
    const { imageId, traceId } = await uploadImage(cook, household);
    expect((await pushVerdict(traceId, 'pass', { query: signedQuery('other-token') })).statusCode).toBe(403);
    expect((await pushVerdict(traceId, 'pass', { query: 'timestamp=1&nonce=n' })).statusCode).toBe(403);
    expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>().status).toBe('checking');
  });

  it('warns on verified media-check errors without changing the image', async () => {
    const { cook, household } = await kitchen('errcode');
    const { imageId, traceId } = await uploadImage(cook, household);
    const warn = vi.spyOn(app.log, 'warn');
    const forged = await pushVerdict(traceId, 'pass', { errcode: -1008, query: signedQuery('other-token') });
    expect(forged.statusCode).toBe(403);
    expect(warn).not.toHaveBeenCalled();

    const res = await pushVerdict(traceId, 'pass', { errcode: -1008 });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('success');
    expect(warn.mock.calls).toEqual([[{ trace_id: traceId, errcode: -1008 }, 'WeChat media check callback has no verdict']]);
    expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>().status).toBe('checking');
  });

  it('ignores verdicts arriving twice', async () => {
    const { cook, household } = await kitchen('duplicate-verdict');
    const { imageId, traceId } = await uploadImage(cook, household);
    await pass(traceId);
    expect((await pushVerdict(traceId, 'risky')).statusCode).toBe(200);
    expect((await call(cook, 'GET', `/uploads/${imageId}`)).json<UploadStatus>().status).toBe('pass');
  });

  it('answers the URL verification handshake', async () => {
    const ok = await app.inject({ method: 'GET', url: `/wechat/events?${signedQuery()}&echostr=hello` });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe('hello');
    expect((await app.inject({ method: 'GET', url: `/wechat/events?${signedQuery('x')}&echostr=hello` })).statusCode).toBe(403);
  });
});

describe('publishing dishes (4.3)', () => {
  it('rejects members who are not on cook duty', async () => {
    const { member, household } = await kitchen('non-cook');
    const res = await call(member, 'POST', '/dishes', dishBody([]), household);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe(ERROR_CODES.FORBIDDEN);
    expect(await db.select().from(dishes)).not.toContainEqual(expect.objectContaining({ householdId: household }));
  });

  it('rejects a 10th image', async () => {
    const { cook, household } = await kitchen('ten');
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push((await uploadImage(cook, household)).imageId);
    const res = await call(cook, 'POST', '/dishes', dishBody(ids), household);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: ERROR_CODES.VALIDATION_FAILED, message: '每道菜最多 9 张图片' });
    expect(await publish(cook, household, ids.slice(0, 9))).toMatchObject({ status: 'pending' });
  });

  it('rejects text that fails the synchronous check and saves nothing', async () => {
    const { cook, household } = await kitchen('text');
    const res = await call(cook, 'POST', '/dishes', dishBody([], { description: '含违规内容' }), household);
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: ERROR_CODES.CONTENT_REJECTED, message: '描述未通过检测，请修改后重试' });
    expect(checker.texts.map(t => t.scene)).toContain(3);
    expect(await list(cook, household)).toEqual([]);
    checker.unavailable = true;
    expect((await call(cook, 'POST', '/dishes', dishBody([]), household)).statusCode).toBe(503);
  });

  it('rejects images that are not completed uploads of this household', async () => {
    const { cook, household } = await kitchen('foreign');
    const other = await kitchen('foreign-2');
    const foreign = await uploadImage(other.cook, other.household);
    expect((await call(cook, 'POST', '/dishes', dishBody([foreign.imageId]), household)).statusCode).toBe(422);
    const ticket = (await call(cook, 'POST', '/uploads', { purpose: 'dish', contentType: 'image/jpeg' }, household)).json<UploadTicket>();
    const res = await call(cook, 'POST', '/dishes', dishBody([ticket.imageId]), household);
    expect(res.json().error).toMatchObject({ code: ERROR_CODES.VALIDATION_FAILED, message: '图片尚未上传完成' });
  });

  it('stays pending until every image passes, then lists the dish', async () => {
    const { cook, member, household } = await kitchen('approve');
    const a = await uploadImage(cook, household);
    const b = await uploadImage(cook, household);
    const dish = await publish(cook, household, [a.imageId], { steps: [{ text: '装盘', imageId: b.imageId }] });
    expect(dish).toMatchObject({ status: 'pending', published: null, draft: { status: 'pending', name: '番茄炒蛋' } });
    await pass(a.traceId);
    expect((await detail(cook, household, dish.id)).json<DishDetail>().status).toBe('pending');
    expect((await detail(member, household, dish.id)).statusCode).toBe(404);
    await pass(b.traceId);
    const shown = (await detail(member, household, dish.id)).json<DishDetail>();
    expect(shown).toMatchObject({ status: 'listed', draft: null, published: { status: 'approved', description: '酸甜下饭' } });
    expect(shown.published!.steps[0]!.image).toEqual({
      id: b.imageId,
      status: 'pass',
      url: `https://fake-bucket.cos.test/households/${household}/dishes/${b.imageId}?signed=1`,
    });
  });

  it('resolves step images sent with upper-case ids', async () => {
    const { cook, member, household } = await kitchen('step-case');
    const step = await uploadImage(cook, household);
    await pass(step.traceId);
    const dish = await publish(cook, household, [], { steps: [{ text: '装盘', imageId: step.imageId.toUpperCase() }] });
    const shown = (await detail(member, household, dish.id)).json<DishDetail>();
    expect(shown.published!.steps[0]!.image).toMatchObject({ id: step.imageId, status: 'pass' });
  });

  it('marks the dish blocked when any image is blocked', async () => {
    const { cook, household } = await kitchen('blocked');
    const a = await uploadImage(cook, household);
    const b = await uploadImage(cook, household);
    const dish = await publish(cook, household, [a.imageId, b.imageId]);
    await pass(a.traceId);
    await pushVerdict(b.traceId, 'risky');
    const shown = (await detail(cook, household, dish.id)).json<DishDetail>();
    expect(shown.status).toBe('blocked');
    expect(shown.draft!.images.map(image => image.status)).toEqual(['pass', 'blocked']);
    expect(shown.draft!.images[1]!.url).not.toBeNull();
  });

  it('lists an image-free dish once its text passes', async () => {
    const { cook, member, household } = await kitchen('text-only');
    const dish = await publish(cook, household, []);
    expect(dish.status).toBe('listed');
    expect((await detail(member, household, dish.id)).json<DishDetail>().published!.ingredients).toEqual([
      { name: '番茄', quantity: '2', unit: '个' },
      { name: '盐' },
    ]);
  });
});

describe('editing dishes (4.4)', () => {
  it('serves the previous published revision while an edit is under review', async () => {
    const { cook, member, household } = await kitchen('edit');
    const dish = await publish(cook, household, []);
    const image = await uploadImage(cook, household);
    const edit = await call(cook, 'PUT', `/dishes/${dish.id}`, dishBody([image.imageId], { description: '加了葱花' }), household);
    expect(edit.statusCode).toBe(200);
    expect(edit.json<DishDetail>()).toMatchObject({
      status: 'listed',
      published: { description: '酸甜下饭' },
      draft: { status: 'pending', description: '加了葱花' },
    });
    const during = (await detail(member, household, dish.id)).json<DishDetail>();
    expect(during).toMatchObject({ published: { description: '酸甜下饭' }, draft: null });
    expect((await list(cook, household))[0]).toMatchObject({ status: 'listed', revisionStatus: 'pending' });
    expect((await list(member, household))[0]).toMatchObject({ revisionStatus: null });

    await pass(image.traceId);
    expect((await detail(member, household, dish.id)).json<DishDetail>().published!.description).toBe('加了葱花');
  });

  it('lets a blocked revision be fixed and resubmitted', async () => {
    const { cook, member, household } = await kitchen('resubmit');
    const bad = await uploadImage(cook, household);
    const dish = await publish(cook, household, [bad.imageId]);
    await pushVerdict(bad.traceId, 'risky');
    expect((await call(cook, 'PUT', `/dishes/${dish.id}`, dishBody([bad.imageId]), household)).statusCode).toBe(422);

    const good = await uploadImage(cook, household);
    const resubmitted = await call(cook, 'PUT', `/dishes/${dish.id}`, dishBody([good.imageId]), household);
    expect(resubmitted.json<DishDetail>().status).toBe('pending');
    await pass(good.traceId);
    expect((await detail(member, household, dish.id)).json<DishDetail>().status).toBe('listed');
  });
});

describe('listing state (4.5)', () => {
  it('derives every status', () => {
    expect(deriveDishStatus('listed', 'rev', 'pending')).toBe('listed');
    expect(deriveDishStatus('listed', null, 'pending')).toBe('pending');
    expect(deriveDishStatus('listed', null, 'blocked')).toBe('blocked');
    expect(deriveDishStatus('listed', 'rev', 'blocked')).toBe('listed');
    expect(deriveDishStatus('unlisted', 'rev', 'approved')).toBe('unlisted');
    expect(deriveDishStatus('unlisted', null, 'blocked')).toBe('unlisted');
  });

  it('reports listed, pending, blocked and unlisted dishes to the cook', async () => {
    const { cook, household } = await kitchen('four');
    const listed = await publish(cook, household, [], { name: '已上架' });
    const pendingImage = await uploadImage(cook, household);
    const pending = await publish(cook, household, [pendingImage.imageId], { name: '审核中' });
    const blockedImage = await uploadImage(cook, household);
    const blocked = await publish(cook, household, [blockedImage.imageId], { name: '被拦截' });
    await pushVerdict(blockedImage.traceId, 'risky');
    const unlisted = await publish(cook, household, [], { name: '已下架' });
    const res = await call(cook, 'PUT', `/dishes/${unlisted.id}/listing`, { listing: 'unlisted' }, household);
    expect(res.json<DishDetail>().status).toBe('unlisted');

    const statuses = Object.fromEntries((await list(cook, household)).map(d => [d.id, d.status]));
    expect(statuses).toEqual({
      [listed.id]: 'listed',
      [pending.id]: 'pending',
      [blocked.id]: 'blocked',
      [unlisted.id]: 'unlisted',
    });
  });

  it('hides unlisted dishes from the menu but keeps their content readable, and can relist', async () => {
    const { cook, member, household } = await kitchen('unlist');
    const dish = await publish(cook, household, []);
    expect((await call(member, 'PUT', `/dishes/${dish.id}/listing`, { listing: 'unlisted' }, household)).statusCode).toBe(403);
    await call(cook, 'PUT', `/dishes/${dish.id}/listing`, { listing: 'unlisted' }, household);
    expect(await list(member, household)).toEqual([]);
    const old = await detail(member, household, dish.id);
    expect(old.statusCode).toBe(200);
    expect(old.json<DishDetail>()).toMatchObject({ status: 'unlisted', published: { name: '番茄炒蛋' } });

    await call(cook, 'PUT', `/dishes/${dish.id}/listing`, { listing: 'listed' }, household);
    expect((await list(member, household)).map(d => d.id)).toEqual([dish.id]);
  });
});

describe('dish list and detail (4.6)', () => {
  it('shows members only listed dishes and cooks everything, searchable by name', async () => {
    const { cook, member, household } = await kitchen('visible');
    const listed = await publish(cook, household, [], { name: '红烧肉' });
    const image = await uploadImage(cook, household);
    const pending = await publish(cook, household, [image.imageId], { name: '红烧鱼' });

    expect((await list(member, household)).map(d => d.id)).toEqual([listed.id]);
    expect((await list(cook, household)).map(d => d.id).sort()).toEqual([listed.id, pending.id].sort());
    expect((await list(cook, household, '鱼')).map(d => d.id)).toEqual([pending.id]);
    expect((await list(member, household, '鱼'))).toEqual([]);
    expect((await list(member, household, '红烧')).map(d => d.name)).toEqual(['红烧肉']);
    expect(await list(cook, household, '%')).toEqual([]);
  });

  it('keeps dishes inside their household', async () => {
    const { cook, household } = await kitchen('scope-a');
    const other = await kitchen('scope-b');
    const dish = await publish(cook, household, []);
    expect(await list(other.cook, other.household)).toEqual([]);
    expect((await detail(other.cook, other.household, dish.id)).statusCode).toBe(404);
    expect((await detail(other.cook, household, dish.id)).statusCode).toBe(404);
  });

  it('signs image URLs only for viewers allowed to see them', async () => {
    const { cook, member, household } = await kitchen('signed');
    const listedImage = await uploadImage(cook, household);
    const dish = await publish(cook, household, [listedImage.imageId]);
    await pass(listedImage.traceId);
    const checking = await uploadImage(cook, household);
    await call(cook, 'PUT', `/dishes/${dish.id}`, dishBody([checking.imageId, listedImage.imageId]), household);

    // A second cook in the household sees the draft but not the author's unchecked image.
    expect((await call(member, 'PUT', `/households/${household}/cook`, { isCook: true }, household)).statusCode).toBe(200);
    const asOtherCook = (await detail(member, household, dish.id)).json<DishDetail>();
    expect(asOtherCook.draft!.images.map(i => i.url)).toEqual([
      null,
      `https://fake-bucket.cos.test/households/${household}/dishes/${listedImage.imageId}?signed=1`,
    ]);
    const asAuthor = (await detail(cook, household, dish.id)).json<DishDetail>();
    expect(asAuthor.draft!.images.every(i => i.url !== null)).toBe(true);
    const summary = (await list(member, household))[0]!;
    expect(summary.cover).toMatchObject({ id: listedImage.imageId, url: expect.stringContaining('?signed=1') });
  });
});

describe('dish list pages', () => {
  it('walks every sort page by page without repeats or gaps', async () => {
    const { cook, member, household } = await kitchen('pages');
    const made: string[] = [];
    for (const name of ['一', '二', '三']) {
      made.push((await publish(cook, household, [], { name })).id);
      clock = new Date(clock.getTime() + 1000);
    }
    for (const sort of ['newest', 'rating', 'recentlyOrdered']) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const query = `/dishes?sort=${sort}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const res = await call(member, 'GET', query, undefined, household);
        expect(res.statusCode, res.body).toBe(200);
        const page = res.json<DishListResponse>();
        expect(page.dishes.length).toBeLessThanOrEqual(2);
        seen.push(...page.dishes.map(d => d.id));
        cursor = page.nextCursor;
      } while (cursor);
      // No reviews or orders yet, so every sort falls back to newest first.
      expect(seen, sort).toEqual([...made].reverse());
    }
  });

  it('rejects a cursor it did not issue', async () => {
    const { member, household } = await kitchen('bad-cursor');
    for (const cursor of ['%%%', Buffer.from('["x","y"]').toString('base64url'), Buffer.from('{}').toString('base64url')]) {
      const res = await call(member, 'GET', `/dishes?cursor=${encodeURIComponent(cursor)}`, undefined, household);
      expect(res.statusCode, cursor).toBe(422);
    }
  });
});

describe('recheck of images without a verdict (4.7)', () => {
  it('resubmits images still checking after 30 minutes and accepts the new trace only', async () => {
    const deps = { db, storage, checker };
    // Earlier tests in this file share the schema; give their still-checking images a verdict.
    await db.update(images).set({ checkStatus: 'pass' }).where(eq(images.checkStatus, 'checking'));
    const { cook, household } = await kitchen('recheck');
    const { imageId, traceId } = await uploadImage(cook, household);
    const dish = await publish(cook, household, [imageId]);

    expect(await recheckPendingImages(deps, new Date(clock.getTime() + IMAGE_RECHECK_MS - 1))).toBe(0);
    const later = new Date(clock.getTime() + IMAGE_RECHECK_MS);
    expect(await recheckPendingImages(deps, later)).toBe(1);
    const resubmitted = checker.images.at(-1)!;
    expect(resubmitted).toMatchObject({ openid: 'openid-cook-recheck', scene: 3 });
    expect(resubmitted.traceId).not.toBe(traceId);
    const [row] = await db.select().from(images).where(eq(images.id, imageId));
    expect(row).toMatchObject({ checkStatus: 'checking', traceId: resubmitted.traceId, submittedAt: later });
    expect(await recheckPendingImages(deps, later)).toBe(0);

    await pass(traceId);
    expect((await detail(cook, household, dish.id)).json<DishDetail>().status).toBe('pending');
    await pass(resubmitted.traceId);
    expect((await detail(cook, household, dish.id)).json<DishDetail>().status).toBe('listed');
  });

  it('keeps the image due when resubmission fails', async () => {
    const { cook, household } = await kitchen('recheck-down');
    const { imageId, traceId } = await uploadImage(cook, household);
    checker.unavailable = true;
    const later = new Date(clock.getTime() + IMAGE_RECHECK_MS);
    expect(await recheckPendingImages({ db, storage, checker }, later)).toBe(0);
    const [row] = await db.select().from(images).where(eq(images.id, imageId));
    expect(row).toMatchObject({ checkStatus: 'checking', traceId });
  });
});

describe('unused image cleanup', () => {
  it('deletes day-old unreferenced uploads with their objects, keeping dish images and avatars', async () => {
    const { cook, household } = await kitchen('cleanup');
    const orphan = await uploadImage(cook, household);
    const used = await uploadImage(cook, household);
    await publish(cook, household, [used.imageId]);
    const ticket = (await call(cook, 'POST', '/uploads', { purpose: 'avatar', contentType: 'image/png' })).json<UploadTicket>();
    expect((await call(cook, 'POST', `/uploads/${ticket.imageId}/complete`)).statusCode).toBe(200);
    expect((await call(cook, 'PUT', '/me', { avatarImageId: ticket.imageId })).statusCode).toBe(200);
    const fresh = await uploadImage(cook, household);
    const ids = [orphan.imageId, used.imageId, ticket.imageId, fresh.imageId];
    await db.update(images).set({ createdAt: new Date(clock.getTime() - UNUSED_IMAGE_TTL_MS) })
      .where(inArray(images.id, ids.slice(0, 3)));

    await deleteUnusedImages({ db, storage }, clock);

    const left = await db.select({ id: images.id }).from(images).where(inArray(images.id, ids));
    expect(left.map(row => row.id).sort()).toEqual(ids.slice(1).sort());
    expect(storage.deleted).toEqual([`households/${household}/dishes/${orphan.imageId}`]);
  });

  it('keeps the row when the object delete fails, for the next run', async () => {
    const { cook, household } = await kitchen('cleanup-fail');
    const orphan = await uploadImage(cook, household);
    await db.update(images).set({ createdAt: new Date(clock.getTime() - UNUSED_IMAGE_TTL_MS) }).where(eq(images.id, orphan.imageId));
    const failing = { delete: () => Promise.reject(new Error('COS down')) };
    expect(await deleteUnusedImages({ db, storage: failing }, clock)).toBe(0);
    expect(await db.select().from(images).where(eq(images.id, orphan.imageId))).toHaveLength(1);
  });
});
