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
  token: string;
  appid?: string;
}

/** Configure WeChat message push as JSON, plaintext mode. GET verifies the URL, POST receives events. */
export function registerWechatEvents(app: FastifyInstance, { db, token, appid }: EventsDeps) {
  if (!token) throw new Error('WeChat events token is required');

  function verifySignature(query: unknown) {
    const parsed = signatureQuery.safeParse(query);
    const forbidden = () => new AppError(403, ERROR_CODES.FORBIDDEN, '微信消息验签失败');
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
    verifySignature(request.query);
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
