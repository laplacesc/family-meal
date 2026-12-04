import type { ImagePurpose, UploadStatus, UploadTicket } from '@family-meal/shared';
import type { AppGlobal } from '../../app';

/** Mirrors the server's per-object limit (apps/server/src/providers/cloud-storage.ts). */
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

const CONTENT_TYPE_BY_FORMAT: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  bmp: 'image/bmp',
};

/**
 * Opens the album/camera image picker. Resolves with the chosen temp file paths, or `[]` when
 * the user cancels, so callers can treat cancellation as "nothing to do".
 */
export function chooseImages(count: number): Promise<string[]> {
  return new Promise((resolve, reject) => {
    wx.chooseMedia({
      count,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success: (result) => resolve(result.tempFiles.map((file) => file.tempFilePath)),
      fail: (error) => {
        if (error.errMsg && error.errMsg.includes('cancel')) resolve([]);
        else if (error.errMsg && error.errMsg.includes('privacy')) reject(new Error('需要同意隐私保护指引后才能选择图片'));
        else reject(new Error(error.errMsg || '选择图片失败'));
      },
    });
  });
}

/**
 * Compresses (JPEG only), detects the content type, then runs the full upload flow:
 * ticket → `wx.cloud.uploadFile` to the returned cloudPath → complete. Resolves with the
 * server's post-complete image status (`checking` / `pass` / `blocked`).
 */
export async function uploadImage(filePath: string, purpose: ImagePurpose): Promise<UploadStatus> {
  const format = await imageFormat(filePath);
  const contentType = CONTENT_TYPE_BY_FORMAT[format];
  if (!contentType) throw new Error('仅支持 JPG、PNG、GIF、BMP 图片');

  const source = contentType === 'image/jpeg' ? await compressImage(filePath) : filePath;
  if (fileSize(source) > MAX_UPLOAD_BYTES) throw new Error('图片过大，请选择更小的图片');

  const api = getApp<AppGlobal>().api;
  const ticket = await api.request<UploadTicket>({
    path: '/uploads',
    method: 'POST',
    data: { purpose },
  });
  await uploadToCloud(ticket.cloudPath, source);
  return api.request<UploadStatus>({ path: `/uploads/${ticket.imageId}/complete`, method: 'POST' });
}

/** Waits 1, 2, 3, then 5 seconds between polls. */
const CHECK_POLL_DELAYS_MS = [1000, 2000, 3000, 5000];
/** After this long without a verdict the watcher gives up and calls `onSlow`. */
const CHECK_POLL_LIMIT_MS = 60_000;

/**
 * Polls `GET /uploads/:id` until WeChat's verdict (`pass` / `blocked`) arrives, or 60 seconds
 * passes (`onSlow`). A failed poll is retried on the next round. Returns a function that stops the
 * watcher; callbacks never fire after it is called.
 */
export function watchImageCheck(
  imageId: string,
  onSettled: (status: UploadStatus) => void,
  onSlow: () => void,
): () => void {
  const deadline = Date.now() + CHECK_POLL_LIMIT_MS;
  let stopped = false;
  let attempt = 0;
  /** 0 until the first poll is scheduled; clearing timer 0 is a no-op. */
  let timer = 0;
  const timeout = setTimeout(() => {
    stop();
    onSlow();
  }, CHECK_POLL_LIMIT_MS);

  function stop() {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(timeout);
  }

  const schedule = () => {
    const delay = CHECK_POLL_DELAYS_MS[Math.min(attempt, CHECK_POLL_DELAYS_MS.length - 1)]!;
    if (Date.now() + delay >= deadline) return;
    attempt += 1;
    timer = setTimeout(() => {
      if (Date.now() < deadline) void poll();
    }, delay);
  };

  const poll = async () => {
    let status: UploadStatus | null = null;
    try {
      status = await getApp<AppGlobal>().api.request<UploadStatus>({ path: `/uploads/${imageId}` });
    } catch {
      // Transient failure; the next round asks again.
    }
    if (stopped) return;
    if (status !== null && (status.status === 'pass' || status.status === 'blocked')) {
      stop();
      onSettled(status);
      return;
    }
    schedule();
  };

  schedule();
  return stop;
}

function imageFormat(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.getImageInfo({
      src,
      success: (result) => resolve(result.type),
      fail: (error) => reject(new Error(error.errMsg || '读取图片失败')),
    });
  });
}

function compressImage(src: string): Promise<string> {
  return new Promise((resolve, reject) => {
    wx.compressImage({
      src,
      quality: 80,
      success: (result) => resolve(result.tempFilePath),
      fail: (error) => reject(new Error(error.errMsg || '图片压缩失败')),
    });
  });
}

function fileSize(path: string): number {
  const stats = wx.getFileSystemManager().statSync(path);
  if (Array.isArray(stats)) return stats[0]?.stats.size ?? 0;
  return stats.size;
}

/** The base library below 2.23.0 has no Cloud Run storage support. */
function uploadToCloud(cloudPath: string, filePath: string): Promise<void> {
  if (!wx.cloud) return Promise.reject(new Error('当前微信版本不支持云存储上传，请升级微信'));
  // The mini program runtime predates Promise.withResolvers.
  return new Promise((resolve, reject) => {
    wx.cloud.uploadFile({
      cloudPath,
      filePath,
      config: { env: __MP_CLOUD_ENV__ },
      success: () => resolve(),
      fail: (error) => reject(new Error(error.errMsg || '图片上传失败')),
    });
  });
}
