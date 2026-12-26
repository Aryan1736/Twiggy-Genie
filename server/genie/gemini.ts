import { createGoogle } from '@ai-sdk/google';
import { APICallError, generateText, jsonSchema, tool, type ModelMessage } from 'ai';
import { z } from 'zod';
import { proposedAction } from '../../shared/genie.ts';
import { geminiError, retryGemini, type RequestGate } from './gemini-retry.ts';
import { semanticIntentSchema } from './intent.ts';
import { ProviderFailure, type GenieProvider, type ProviderInput } from './provider.ts';
import { genieInstructions, geniePromptVersion } from './prompt.ts';

export const defaultGeminiModel = 'gemini-3.5-flash-lite';
export const providerTimeoutMs = 20_000;
const proposalName = 'propose_cart_action';
const intentToolName = 'interpret_intent';
const proposalInput = z.strictObject({ action_json: z.string().min(1).max(800) });

export function createGeminiProvider(apiKey: string, modelId = defaultGeminiModel, transportFetch?: typeof fetch,
  gate?: RequestGate): GenieProvider {
  const beginTurn = (): GenieProvider['step'] => {
    const exchange: ModelMessage[] = [];
    let pending: { id: string; name: string }[] = [];
    return async (input: ProviderInput) => {
      const started = performance.now();
      const expires = input.deadline ?? started + providerTimeoutMs;
      const directTimeout = input.deadline === undefined ? AbortSignal.timeout(providerTimeoutMs) : undefined;
      const signal = directTimeout ? AbortSignal.any([input.signal, directTimeout]) : input.signal;
      const pause = input.pauseForPacing;
      const requestGate: RequestGate | undefined = gate && pause ? signal => pause(() => gate(signal, Infinity)) : gate;
      const google = createGoogle({ apiKey, fetch: retryGemini(transportFetch ?? fetch, signal,
        input.currentDeadline ?? expires, input.onRequest, requestGate) });
      try {
        if (!/^gemini-[a-z0-9][a-z0-9.-]{0,79}$/.test(modelId)) throw new ProviderFailure('PROVIDER_MODEL');
        if (pending.length > 0) {
          const batch = input.observations.slice(-pending.length);
          if (batch.length !== pending.length) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
          exchange.push({
            role: 'tool',
            content: pending.map((entry, idx) => {
              const observation = batch[idx];
              if (observation?.name !== entry.name) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
              const payload = observation.error
                ? { error: observation.error, ...(observation.detail ? { message: observation.detail } : {}) }
                : (observation.data ?? { ok: true });
              return {
                type: 'tool-result' as const,
                toolCallId: entry.id,
                toolName: entry.name,
                output: { type: 'text' as const, value: JSON.stringify(payload).slice(0, 18_000) }
              };
            })
          });
          pending = [];
        }
        const toolMap = Object.fromEntries(input.tools.map(({ name, description, inputSchema }) => [
          name, tool({ description, inputSchema: jsonSchema(inputSchema) })
        ]));
        const tools = input.agent_mode
          ? toolMap
          : input.action_candidate
            ? {
                ...toolMap,
                [proposalName]: tool({
                  description: 'Propose the exact host-provided cart or cancellation action. Provide its JSON object encoded as a string.',
                  inputSchema: proposalInput
                })
              }
            : {
                ...toolMap,
                [intentToolName]: tool({
                  description: 'Return a structured, untrusted interpretation of the user request.',
                  inputSchema: semanticIntentSchema
                })
              };
        const result = await generateText({
          model: google(modelId), maxRetries: 0, maxOutputTokens: 1536,
          abortSignal: signal,
          system: genieInstructions,
          messages: [
            { role: 'user', content: `Host context (${geniePromptVersion}): ${JSON.stringify({
              saved: input.saved,
              task_constraints: input.shopping,
              ...(input.reply_language ? { reply_language: input.reply_language } : {}),
              pending_checkout: input.checkout_pending,
              clarification: input.clarification,
              ...(input.recommendations?.length ? { last_recommendations: input.recommendations } : {}),
              ...(input.cart_summary ? { cart_summary: input.cart_summary } : {}),
              ...(input.recent_edited_item ? { recent_edited_item: input.recent_edited_item } : {}),
              ...(input.recommended_option ? { recommended_option: input.recommended_option } : {}),
              ...(input.recent_orders?.length ? { recent_orders: input.recent_orders } : {}),
              ...(input.preferences ? { preferences: input.preferences } : {}),
              ...(input.time_context ? { time_context: input.time_context } : {}),
              ...(input.action_candidate ? { action_candidate: input.action_candidate } : {}),
              instruction: 'Use the conversation below as the user dialogue.'
            })}` },
            ...input.messages.map(({ role, text }) => ({ role, content: text })),
            ...exchange
          ],
          tools,
          toolChoice: input.action_candidate ? { type: 'tool', toolName: proposalName as keyof typeof tools } : 'auto',
          providerOptions: { google: { thinkingConfig: { thinkingLevel: 'minimal', includeThoughts: false } } }
        });
        const usage = { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens };
        const metrics = { latency_ms: Math.round(performance.now() - started), usage };

        if (result.toolCalls.length === 0) {
          if (!result.text.trim()) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
          return { ...metrics, output: { type: 'answer', text: result.text.trim().slice(0, 2000) } };
        }

        if (input.agent_mode) {
          const calls = result.toolCalls.slice(0, 4);
          if (calls.some(call => ('invalid' in call && call.invalid) || !Object.hasOwn(tools, call.toolName))) {
            throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
          }
          const callIds = new Set(calls.map(c => c.toolCallId));
          for (const message of result.response.messages) {
            if (message.role !== 'assistant' || typeof message.content === 'string') continue;
            const content = message.content.filter(part => part.type === 'tool-call' && callIds.has(part.toolCallId));
            if (content.length) exchange.push({ ...message, content });
          }
          pending = calls.map(call => ({ id: call.toolCallId, name: call.toolName }));
          return {
            ...metrics,
            output: calls.length === 1
              ? { type: 'tool', name: calls[0].toolName, args: calls[0].input }
              : { type: 'tools', calls: calls.map(c => ({ id: c.toolCallId, name: c.toolName, args: c.input })) }
          };
        }

        // Legacy single-call path (preserved for unit/provider compatibility).
        if (result.toolCalls.length > 1) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
        const call = result.toolCalls[0];
        if ('invalid' in call && call.invalid) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
        if (call.toolName === proposalName) {
          const { action_json } = proposalInput.parse(call.input);
          return { ...metrics, output: { type: 'action', proposal: proposedAction.parse(JSON.parse(action_json)) } };
        }
        if (call.toolName === intentToolName) {
          return { ...metrics, output: { type: 'intent', intent: semanticIntentSchema.parse(call.input) } };
        }
        if (!Object.hasOwn(tools, call.toolName)) throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
        for (const message of result.response.messages) {
          if (message.role !== 'assistant' || typeof message.content === 'string') continue;
          const content = message.content.filter(part => part.type === 'tool-call' && part.toolCallId === call.toolCallId);
          if (content.length) exchange.push({ ...message, content });
        }
        pending = [{ id: call.toolCallId, name: call.toolName }];
        return { ...metrics, output: { type: 'tool', name: call.toolName, args: call.input } };
      } catch (error) {
        if (input.signal.aborted) throw new ProviderFailure('TURN_CANCELLED');
        if (directTimeout?.aborted) throw new ProviderFailure('PROVIDER_TIMEOUT');
        if (error instanceof ProviderFailure) throw error;
        if (APICallError.isInstance(error)) {
          const status = error.statusCode;
          if (status === 401 || status === 403) throw new ProviderFailure('PROVIDER_AUTH');
          if (status === 404) throw new ProviderFailure('PROVIDER_MODEL');
          if (status === 429) {
            let body: unknown;
            try { body = JSON.parse(error.responseBody ?? ''); } catch { /* Empty or non-JSON response */ }
            throw new ProviderFailure(geminiError(body).exhausted ? 'PROVIDER_QUOTA_EXHAUSTED' : 'PROVIDER_RATE_LIMIT');
          }
          if (status && status >= 500) throw new ProviderFailure('PROVIDER_UNAVAILABLE');
        }
        throw new ProviderFailure('PROVIDER_INVALID_RESPONSE');
      }
    };
  };
  return { reportsRequests: true, beginTurn, step: input => beginTurn()(input) };
}
