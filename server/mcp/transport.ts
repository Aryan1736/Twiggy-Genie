import { once } from 'node:events';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema, DEFAULT_NEGOTIATED_PROTOCOL_VERSION, ErrorCode, ListToolsRequestSchema, McpError
} from '@modelcontextprotocol/sdk/types.js';
import type { RequestHandler } from 'express';
import { cartGuardKey } from '../../shared/genie-cart.ts';
import type { createAuth } from '../auth.ts';
import { ApiError } from '../errors.ts';
import type { createTools } from './tools.ts';

export function authenticateMcp(verifyBearer: ReturnType<typeof createAuth>['verifyBearer'], appOrigin: string): RequestHandler {
  return async (req, res, next) => {
    const origin = req.get('origin');
    if (origin !== undefined && origin !== appOrigin) {
      throw new ApiError(403, 'ORIGIN_REJECTED', 'Request origin could not be verified.');
    }
    try {
      const user = await verifyBearer(req.get('authorization') ?? '');
      if (res.locals.accountMcpOnly && user.kind !== 'account') {
        throw new ApiError(403, 'HOST_REJECTED', 'Evaluation requests require the configured application host.');
      }
      res.locals.mcpUserId = user.id;
      res.locals.mcpUserKind = user.kind;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) res.set('WWW-Authenticate', 'Bearer realm="twiggy-genie"');
      throw error;
    }
    next();
  };
}

export function handleMcp(tools: ReturnType<typeof createTools>): RequestHandler {
  const definitions = Array.from(tools.values(), tool => tool.definition);
  return async (req, res) => {
    const version = req.get('MCP-Protocol-Version') ?? DEFAULT_NEGOTIATED_PROTOCOL_VERSION;
    if (Array.isArray(req.body) && (req.body.length === 0 || version !== '2025-03-26')) {
      throw new ApiError(400, 'INVALID_INPUT', 'Expected a single MCP message.');
    }
    const userId: string = res.locals.mcpUserId;
    // The registry is shared. SDK request state and the verified identity belong to one HTTP request.
    const server = new Server({ name: 'twiggy-genie', version: '0.1.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions }));
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      const tool = tools.get(params.name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, 'Unknown tool.');
      return tool.call(userId, params.arguments ?? {}, res.locals.mcpUserKind === 'account' ? params._meta?.[cartGuardKey] : undefined);
    });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    const closeListener = new AbortController();
    try {
      await server.connect(transport);
      if (res.destroyed) return;
      const disconnected = once(res, 'close', { signal: closeListener.signal });
      // A disconnected client loses the receipt. An admitted commerce transaction may still commit.
      await Promise.race([transport.handleRequest(req, res, req.body ?? null), disconnected]);
    } finally {
      closeListener.abort();
      await server.close();
    }
  };
}
