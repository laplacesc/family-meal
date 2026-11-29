import { ERROR_CODES } from '@family-meal/shared';
import type { ErrorCode, ErrorResponse } from '@family-meal/shared';
import type { FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function installErrors(app: FastifyInstance) {
  const body = (code: ErrorCode, message: string, details?: Record<string, unknown>): ErrorResponse =>
    ({ error: details ? { code, message, details } : { code, message } });
  app.setNotFoundHandler((_request, reply) => {
    reply.code(404).send(body(ERROR_CODES.NOT_FOUND, '资源不存在'));
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      reply.code(error.status).send(body(error.code, error.message, error.details));
    } else if (error instanceof ZodError) {
      reply.code(422).send(body(ERROR_CODES.VALIDATION_FAILED, '请检查提交内容'));
    } else if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' &&
               error.statusCode >= 400 && error.statusCode < 500) {
      reply.code(error.statusCode).send(body(ERROR_CODES.BAD_REQUEST, '请求格式无效'));
    } else {
      request.log.error({ errorType: error instanceof Error ? error.name : typeof error }, 'Unhandled request error');
      reply.code(500).send(body(ERROR_CODES.INTERNAL, '服务暂时不可用，请稍后重试'));
    }
  });
}
