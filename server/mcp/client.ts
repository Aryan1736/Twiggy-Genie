import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mcpToolError, mcpTools, type McpInput, type McpOutput, type McpToolName } from '../../shared/mcp.ts';
import { cartGuardKey, type CartGuard } from '../../shared/genie-cart.ts';

/** Connect to a trusted /mcp URL using a credential held by the host. */
export async function connectMcp(endpoint: URL, token: string, options?: {
  signal?: AbortSignal;
  fetch?: typeof fetch;
}) {
  const requestOptions = options && { timeout: 8_000, signal: options.signal };
  const client = new Client({ name: 'twiggy-genie-client', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
    fetch: requestOptions && ((input, init) => (options?.fetch ?? fetch)(input, {
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(requestOptions.timeout),
        ...[init?.signal, options?.signal].filter((signal): signal is AbortSignal => !!signal)])
    }))
  });
  try {
    await client.connect(transport, requestOptions);
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    listTools: () => client.listTools(undefined, requestOptions),
    async call<Name extends McpToolName>(name: Name, args: McpInput<Name>, guard?: CartGuard) {
      const result = await client.callTool({
        name, arguments: args, ...(guard ? { _meta: { [cartGuardKey]: guard } } : {})
      }, undefined, requestOptions);
      if (result.isError === true) {
        const parsed = mcpToolError.safeParse(result.structuredContent);
        if (!parsed.success) throw new Error('Invalid MCP tool error.');
        return { ok: false as const, error: parsed.data.error };
      }
      const parsed = mcpTools[name].output.safeParse(result.structuredContent);
      if (!parsed.success) throw new Error('Invalid MCP tool result.');
      return { ok: true as const, data: parsed.data as McpOutput<Name> };
    },
    close: () => client.close()
  };
}
