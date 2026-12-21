import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, string>;

  constructor(status: number, code: string, message: string, details?: Record<string, string>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const unauthenticated = () => new ApiError(401, 'UNAUTHENTICATED', 'Authentication required.');
export const invalidCredentials = () => new ApiError(401, 'UNAUTHENTICATED', 'Invalid email or password.');

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) return next(new Error('Response interrupted.'));
  if (error instanceof ZodError) {
    res.status(400).json({ error: {
      code: 'INVALID_INPUT',
      message: 'Check the request fields.',
      details: error.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code }))
    } });
    return;
  }

  const parserType = error && typeof error === 'object' && 'type' in error ? error.type : undefined;
  let failure: ApiError;
  if (error instanceof ApiError) {
    failure = error;
  } else if (parserType === 'entity.too.large') {
    failure = new ApiError(413, 'INVALID_INPUT', 'Request body is too large.');
  } else if (parserType === 'encoding.unsupported' || parserType === 'charset.unsupported') {
    failure = new ApiError(415, 'INVALID_INPUT', 'Unsupported request encoding.');
  } else if (parserType === 'entity.parse.failed' || parserType === 'request.aborted' || parserType === 'request.size.invalid') {
    failure = new ApiError(400, 'INVALID_INPUT', 'Invalid request body.');
  } else if (error instanceof URIError) {
    failure = new ApiError(400, 'INVALID_INPUT', 'Invalid request path.');
  } else {
    console.error(JSON.stringify({ event: 'request_error', request_id: res.locals.requestId }));
    failure = new ApiError(500, 'INTERNAL_ERROR', 'Request failed.');
  }
  res.status(failure.status).json({ error: {
    code: failure.code, message: failure.message, ...(failure.details ? { details: failure.details } : {})
  } });
};
