import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { mcpToolError, mcpTools, type McpToolName } from '../../shared/mcp.ts';
import type { createAuth } from '../auth.ts';
import type { Config } from '../config.ts';
import { connectMcp } from '../mcp/client.ts';

type Auth = ReturnType<typeof createAuth>;
export type AccountPrincipal = Awaited<ReturnType<Auth['authenticateAccount']>>;
export type GenieMcp = Awaited<ReturnType<typeof connectMcp>>;

function endpointFor(config: Config) {
  // The same HTTP listener serves REST and MCP. Never derive its address from a request.
  if (config.HOST === '::1') return new URL(`http://[::1]:${config.PORT}/mcp`);
  if (!config.HOST || ['127.0.0.1', '0.0.0.0', '::'].includes(config.HOST)) {
    return new URL(`http://127.0.0.1:${config.PORT}/mcp`);
  }
  throw new Error('Genie requires a loopback-capable application listener.');
}

export function createGenieMcp(auth: Auth, config: Config, transportFetch?: typeof fetch) {
  return async (principal: AccountPrincipal, signal: AbortSignal) => {
    const endpoint = endpointFor(config);
    const credential = await auth.issueAccountMcp(principal);
    let client: GenieMcp | undefined;
    async function close() {
      try {
        await client?.close();
      } finally {
        // A failed revocation still has bounded expiry and is swept on later issuance.
        await credential.revoke().catch(() => undefined);
      }
    }
    try {
      signal.throwIfAborted();
      client = await connectMcp(endpoint, credential.token, { signal, fetch: transportFetch });
      const listing = await client.listTools();
      if (listing.nextCursor || listing.tools.length !== Object.keys(mcpTools).length) throw new Error('Unexpected MCP tools.');
      for (const name of Object.keys(mcpTools) as McpToolName[]) {
        const expected = mcpTools[name];
        const tool = listing.tools.find(entry => entry.name === name);
        if (!tool || !isDeepStrictEqual(tool.inputSchema, {
          ...z.toJSONSchema(expected.input, { io: 'input', target: 'draft-07' }), type: 'object'
        }) || !isDeepStrictEqual(tool.outputSchema, {
          ...z.toJSONSchema(z.union([expected.output, mcpToolError]), { target: 'draft-07' }), type: 'object'
        })) throw new Error('Unexpected MCP contract.');
      }
      return { ...client, close };
    } catch (error) {
      await close();
      throw error;
    }
  };
}
