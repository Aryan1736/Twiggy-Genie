import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mcpToolError, mcpTools, type McpInput, type McpOutput, type McpToolName } from '../../shared/mcp.ts';

/** Connect to a trusted /mcp URL using an evaluation credential held by the host. */
export async function connectMcp(endpoint: URL, token: string) {
  const client = new Client({ name: 'twiggy-genie-client', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' }
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    listTools: () => client.listTools(),
    async call<Name extends McpToolName>(name: Name, args: McpInput<Name>) {
      const result = await client.callTool({ name, arguments: args });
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
