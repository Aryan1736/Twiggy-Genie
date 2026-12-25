import type { ChatFrameDto, GenieMessageRequestDto } from '../types/contracts.ts';
import { chatFrame } from '../../../shared/chat.ts';
import { ApiClientError, CSRF_HEADER, CSRF_VALUE, parseApiError } from './client.ts';

export function mergeFrames(existing: ChatFrameDto[], incoming: ChatFrameDto[]): ChatFrameDto[] {
  const byId = new Map<string, ChatFrameDto>();
  for (const frame of existing) byId.set(frame.id, frame);
  for (const frame of incoming) byId.set(frame.id, frame);
  return [...byId.values()].sort((a, b) => a.index - b.index);
}

function parseSseRecord(block: string): ChatFrameDto | null {
  const lines = block.split(/\r?\n/);
  const dataLines: string[] = [];
  let id: string | undefined;
  let event: string | undefined;

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue; // ignore empty lines and heartbeat comments
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    const field = line.slice(0, separator);
    const value = line.slice(separator + 1).replace(/^ /, '');
    if (field === 'data') dataLines.push(value);
    if (field === 'id') id = value;
    if (field === 'event') event = value;
  }

  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Received malformed SSE frame data from server.');
  }
  const result = chatFrame.safeParse(parsed);
  if (!result.success || result.data.id !== id || result.data.event.type !== event) {
    throw new Error('Received unexpected ChatFrame shape from server.');
  }
  return result.data;
}

export interface StreamTurnResult {
  receivedDone: boolean;
  frames: ChatFrameDto[];
}

export async function streamGenieMessage(
  conversationId: string,
  payload: GenieMessageRequestDto,
  onFrame: (frame: ChatFrameDto) => void,
  signal?: AbortSignal
): Promise<StreamTurnResult> {
  const response = await fetch(
    `/api/genie/conversations/${encodeURIComponent(conversationId)}/messages`,
    {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        [CSRF_HEADER]: CSRF_VALUE,
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal,
    }
  );

  if (!response.ok) {
    throw await parseApiError(response);
  }

  const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'text/event-stream') {
    throw new ApiClientError(
      response.status,
      'INVALID_RESPONSE',
      'Expected an SSE event stream from the chat server.'
    );
  }

  if (!response.body) {
    throw new ApiClientError(
      response.status,
      'STREAM_UNAVAILABLE',
      'Response body stream is not available.'
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  const frames: ChatFrameDto[] = [];
  const seenIds = new Set<string>();
  let receivedDone = false;

  const processBlock = (block: string) => {
    const frame = parseSseRecord(block);
    if (!frame) return;
    if (
      frame.conversation_id !== conversationId || frame.message_id !== payload.message_id ||
      frame.id !== `${frame.message_id}:${frame.index}:${frame.event.type}` ||
      (frame.event.type === 'done' && frame.event.message_id !== payload.message_id)
    ) throw new Error('Received an SSE frame for a different turn.');
    if (seenIds.has(frame.id)) return;
    if (frame.index !== frames.length) throw new Error('Received out-of-sequence SSE frames.');
    seenIds.add(frame.id);
    frames.push(frame);
    if (frame.event.type === 'done') {
      receivedDone = true;
    }
    onFrame(frame);
  };

  try {
    while (!receivedDone) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Split on blank line boundary (\n\n or \r\n\r\n)
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() ?? '';
      if (buffer.length > 128 * 1024) throw new Error('Incomplete SSE record exceeds the stream limit.');
      for (const part of parts) {
        processBlock(part);
        if (receivedDone) break;
      }
    }
  } finally {
    if (!receivedDone) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  return { receivedDone, frames };
}
