import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UploadStatus } from '@family-meal/shared';
import { watchImageCheck } from '../src/pages/dish/upload';
import { deferred } from './helpers/fake-wx';

const checking: UploadStatus = { imageId: 'img-1', status: 'checking', url: 'https://cos/img-1-preview' };
const passed: UploadStatus = { imageId: 'img-1', status: 'pass', url: 'https://cos/img-1' };

function stubStatuses(replies: Array<UploadStatus | Error>) {
  const request = vi.fn(async () => {
    const reply = replies.shift() ?? checking;
    if (reply instanceof Error) throw reply;
    return reply;
  });
  vi.stubGlobal('getApp', () => ({ api: { request } }));
  return request;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('watchImageCheck', () => {
  it('backs off 1/2/3/5 seconds, survives a failed poll and settles on the verdict', async () => {
    const request = stubStatuses([checking, new Error('offline'), checking, passed]);
    const onSettled = vi.fn();
    const onSlow = vi.fn();
    watchImageCheck('img-1', onSettled, onSlow);

    await vi.advanceTimersByTimeAsync(1000);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenLastCalledWith({ path: '/uploads/img-1' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3000);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4999);
    expect(onSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(onSettled).toHaveBeenCalledExactlyOnceWith(passed);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(request).toHaveBeenCalledTimes(4);
    expect(onSlow).not.toHaveBeenCalled();
  });

  it('gives up within 60 seconds and reports the slow check once', async () => {
    const request = stubStatuses([]);
    const onSettled = vi.fn();
    const onSlow = vi.fn();
    watchImageCheck('img-1', onSettled, onSlow);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSlow).toHaveBeenCalledOnce();
    const polls = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(request).toHaveBeenCalledTimes(polls);
    expect(onSlow).toHaveBeenCalledOnce();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('stops polling and drops an in-flight verdict once stopped', async () => {
    const answer = deferred<UploadStatus>();
    const request = vi.fn(() => answer.promise);
    vi.stubGlobal('getApp', () => ({ api: { request } }));
    const onSettled = vi.fn();
    const onSlow = vi.fn();
    const stop = watchImageCheck('img-1', onSettled, onSlow);

    await vi.advanceTimersByTimeAsync(1000);
    stop();
    answer.resolve(passed);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(request).toHaveBeenCalledOnce();
    expect(onSettled).not.toHaveBeenCalled();
    expect(onSlow).not.toHaveBeenCalled();
  });

  it('reports the deadline even while a status request is still pending', async () => {
    const answer = deferred<UploadStatus>();
    vi.stubGlobal('getApp', () => ({ api: { request: () => answer.promise } }));
    const onSettled = vi.fn();
    const onSlow = vi.fn();
    watchImageCheck('img-1', onSettled, onSlow);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSlow).toHaveBeenCalledOnce();
    answer.resolve(passed);
    await vi.advanceTimersByTimeAsync(1);
    expect(onSettled).not.toHaveBeenCalled();
  });
});
