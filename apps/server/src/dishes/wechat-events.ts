import { createHash, timingSafeEqual } from 'node:crypto';
import { ERROR_CODES } from '@family-meal/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client';
import { AppError } from '../errors';
import { applyImageVerdict } from './images';

const signatureQuery = z.object({
  signature: z.string().regex(/^[a-f0-9]{40}$/),
  timestamp: z.string().regex(/^\d+$/),
  nonce: z.string().min(1),
  encrypt_type: z.string().optional(),
  msg_signature: z.string().optional(),
});

const eventEnvelope = z.object({ MsgType: z.string(), Event: z.string().optional() });
const containerPathCheck = z.object({ action: z.literal('CheckContainerPath') });
// https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync
const mediaVerdict = z.object({
  appid: z.string().min(1),
  trace_id: z.string().min(1),
  version: z.literal(2),
  errcode: z.number().int(),
  result: z.object({
    suggest: z.enum(['pass', 'review', 'risky']),
    label: z.number().int(),
  }).optional(),
});

interface EventsDeps {
  db: Database;
  /** Message push Token for pushes to a public URL; without it, only Cloud Run's internal pushes are accepted. */
  token?: string;
  appid?: string;
}

/**
 * WeChat message push, JSON in plaintext mode. On WeChat Cloud Run the push arrives over the internal link with an
 * `x-wx-source` header and no signature (design D10); with the service closed to the internet nothing else can carry
 * that header. A push to a public URL is verified with the Token instead: GET verifies the URL, POST receives events.
 */
export function registerWechatEvents(app: FastifyInstance, { db, token, appid }: EventsDeps) {
  const forbidden = () => new AppError(403, ERROR_CODES.FORBIDDEN, '微信消息验签失败');

  function verifySignature(query: unknown) {
    if (!token) throw forbidden();
    const parsed = signatureQuery.safeParse(query);
    if (!parsed.success || parsed.data.encrypt_type !== undefined || parsed.data.msg_signature !== undefined) throw forbidden();
    const { signature, timestamp, nonce } = parsed.data;
    const digest = createHash('sha1').update([token, timestamp, nonce].sort().join('')).digest();
    if (!timingSafeEqual(digest, Buffer.from(signature, 'hex'))) throw forbidden();
  }

  app.get('/wechat/events', (request, reply) => {
    verifySignature(request.query);
    const { echostr } = z.object({ echostr: z.string().min(1) }).parse(request.query);
    return reply.type('text/plain').send(echostr);
  });

  app.post('/wechat/events', async (request, reply) => {
    if (typeof request.headers['x-wx-source'] !== 'string') verifySignature(request.query);
    // Cloud Run checks the path when the push is configured; it only needs a 200.
    if (containerPathCheck.safeParse(request.body).success) return reply.type('text/plain').send('success');
    const event = eventEnvelope.safeParse(request.body);
    if (event.success && event.data.MsgType === 'event' && event.data.Event === 'wxa_media_check') {
      const media = mediaVerdict.parse(request.body);
      if (appid !== undefined && appid !== media.appid) throw new AppError(403, ERROR_CODES.FORBIDDEN, '微信小程序标识不匹配');
      if (media.errcode === 0) {
        if (!media.result) throw new AppError(422, ERROR_CODES.VALIDATION_FAILED, '微信检测结果缺失');
        await applyImageVerdict(db, media.trace_id, media.result.suggest === 'pass' ? 'pass' : 'blocked');
      } else {
        // Non-zero errcodes carry no verdict; leave the image due for recheck.
        request.log.warn({ trace_id: media.trace_id, errcode: media.errcode }, 'WeChat media check callback has no verdict');
      }
    }
    return reply.type('text/plain').send('success');
  });
}
