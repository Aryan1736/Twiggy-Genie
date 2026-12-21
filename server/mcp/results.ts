import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ZodError } from 'zod';
import type { z } from 'zod';
import { mcpToolError } from '../../shared/mcp.ts';
import { ApiError } from '../errors.ts';

export function toolResult(structuredContent: Record<string, unknown>, isError = false): CallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }]
  };
}

export function toolFailure(failure: unknown): CallToolResult {
  let error: z.output<typeof mcpToolError>['error'];
  if (failure instanceof ZodError) {
    error = {
      code: 'INVALID_INPUT', message: 'Check the tool arguments.',
      details: failure.issues.map(issue => ({ path: issue.path.join('.'), code: issue.code }))
    };
  } else if (failure instanceof ApiError) {
    error = { code: failure.code, message: failure.message, details: failure.details };
  } else {
    error = { code: 'INTERNAL_ERROR', message: 'Tool execution failed.' };
  }
  return toolResult({ error }, true);
}
