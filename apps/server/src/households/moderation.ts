import { ERROR_CODES } from '@family-meal/shared';
import { AppError } from '../errors';
import { WechatError } from '../providers/wechat';
import type { ContentChecker, ContentScene } from '../providers/wechat';

/** Rejects with 422 CONTENT_REJECTED on a risky verdict and 503 MODERATION_UNAVAILABLE when the check could not run. */
export async function requireCleanText(
  checker: Pick<ContentChecker, 'checkText'>,
  openid: string,
  scene: ContentScene,
  text: string,
) {
  let clean: boolean;
  try {
    clean = await checker.checkText(openid, scene, text);
  } catch (error) {
    if (error instanceof WechatError) {
      throw new AppError(503, ERROR_CODES.MODERATION_UNAVAILABLE, '内容检测暂不可用，请稍后重试');
    }
    throw error;
  }
  if (!clean) throw new AppError(422, ERROR_CODES.CONTENT_REJECTED, '内容未通过检测，请修改后重试');
}
