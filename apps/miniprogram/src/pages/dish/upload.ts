import type { ImagePurpose, UploadStatus, UploadTicket } from '@family-meal/shared';
import type { AppGlobal } from '../../app';

/** Mirrors the server's COS policy limit (apps/server/src/providers/cos.ts). */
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
 * Compresses (JPEG only), detects the content type, then runs the full direct-upload flow:
 * ticket → COS POST → complete. Resolves with the server's post-complete image status
 * (`checking` / `pass` / `blocked`).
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
    data: { purpose, contentType },
  });
  await uploadToCos(ticket.upload, source);
  return api.request<UploadStatus>({ path: `/uploads/${ticket.imageId}/complete`, method: 'POST' });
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

function uploadToCos(upload: UploadTicket['upload'], filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    wx.uploadFile({
      url: upload.url,
      filePath,
      name: 'file',
      formData: upload.fields,
      success: (result) => {
        if (result.statusCode >= 200 && result.statusCode < 300) resolve();
        else reject(new Error(`图片上传失败（HTTP ${result.statusCode}）`));
      },
      fail: (error) => reject(new Error(error.errMsg || '图片上传失败')),
    });
  });
}
