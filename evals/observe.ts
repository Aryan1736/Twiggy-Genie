import { z } from 'zod';
import { mcpToolError, mcpTools, type McpOutput, type McpToolName } from '../shared/mcp.ts';

export type Call = { name: McpToolName; args: Record<string, unknown>; status?: number; code?: string; data?: McpOutput<McpToolName> };
export type ProviderRequest = { started_at?: string; status?: number; failure?: 'http' | 'aborted' | 'network'; input?: number; output?: number; cached?: number; version?: string };

export function observeMcp(calls: Call[], send: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const message = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    if (message?.method !== 'tools/call' || !Object.hasOwn(mcpTools, message.params?.name)) return send(input, init);
    const call: Call = { name: message.params.name, args: message.params.arguments ?? {} };
    calls.push(call);
    const response = await send(input, init);
    call.status = response.status;
    if (response.ok) {
      const envelope = await response.clone().json().catch(() => undefined);
      const result = envelope?.result?.structuredContent;
      call.code = mcpToolError.safeParse(result).data?.error.code;
      call.data = mcpTools[call.name].output.safeParse(result).data;
    }
    return response;
  };
}

const count = z.number().int().nonnegative();
const usage = z.object({ promptTokenCount: count.optional(), candidatesTokenCount: count.optional(),
  thoughtsTokenCount: count.optional(), cachedContentTokenCount: count.optional(), totalTokenCount: count.optional() });

export function observeProvider(requests: ProviderRequest[], send: typeof fetch = fetch, markAttempt?: () => void): typeof fetch {
  return async (input, init) => {
    const request: ProviderRequest = { started_at: new Date().toISOString() };
    requests.push(request);
    markAttempt?.();
    let response: Response;
    try { response = await send(input, init); }
    catch (error) {
      request.failure = init?.signal?.aborted ? 'aborted' : 'network';
      throw error;
    }
    request.status = response.status;
    if (!response.ok) request.failure = 'http';
    if (response.ok || response.headers.get('content-type')?.includes('json')) {
      const result = await response.clone().json().catch(() => undefined);
      const tokens = usage.safeParse(result?.usageMetadata).data;
      if (tokens) {
        request.input = tokens.promptTokenCount;
        if (tokens.promptTokenCount !== undefined && tokens.totalTokenCount !== undefined && tokens.totalTokenCount >= tokens.promptTokenCount) {
          request.output = tokens.totalTokenCount - tokens.promptTokenCount;
        } else if (tokens.candidatesTokenCount !== undefined || tokens.thoughtsTokenCount !== undefined) {
          request.output = (tokens.candidatesTokenCount ?? 0) + (tokens.thoughtsTokenCount ?? 0);
        }
        request.cached = tokens.cachedContentTokenCount ?? 0;
      }
      if (typeof result?.modelVersion === 'string' && /^gemini-[a-z0-9.-]+$/.test(result.modelVersion)) request.version = result.modelVersion;
    }
    return response;
  };
}

export function returnedDishes(call: Call) {
  const data = call.data;
  if (data && 'restaurants' in data) return data.restaurants.flatMap(restaurant => restaurant.dishes);
  if (data && 'dishes' in data) return data.dishes;
  return [];
}

export function cartResult(call: Call) {
  const data = call.data;
  if (!data) return;
  if ('cart' in data) return data.cart;
  if ('warnings' in data) return data;
}
