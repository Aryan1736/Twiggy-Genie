import { genieApi } from './client.ts';
import type { OrderDto } from '../types/contracts.ts';

export interface OrderHistoryPosition {
  cursor?: string;
  conversations: string[];
  before?: number;
  listed: boolean;
}

// Resume at the next conversation or turn page, including after a transient failure.
export async function loadOrderHistory(
  position: OrderHistoryPosition,
  onOrders: (orders: OrderDto[]) => void,
  signal: AbortSignal,
): Promise<boolean> {
  for (let requests = 0; requests < 8; requests++) {
    signal.throwIfAborted();
    const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    const conversationId = position.conversations[0];
    if (conversationId) {
      const history = await genieApi.getConversation(conversationId, { limit: 50, before: position.before }, request);
      signal.throwIfAborted();
      const orders = history.turns.flatMap((turn) => turn.events.flatMap(({ event }) =>
        event.type === 'order' ? [event.order] : []));
      onOrders(orders);
      position.before = history.next_before ?? undefined;
      if (!position.before) position.conversations.shift();
    } else if (!position.listed || position.cursor) {
      const page = await genieApi.listConversations({ limit: 12, cursor: position.cursor }, request);
      signal.throwIfAborted();
      position.conversations = page.conversations.map(({ id }) => id);
      position.cursor = page.next_cursor ?? undefined;
      position.listed = true;
    } else {
      return true;
    }
  }
  return position.listed && !position.cursor && position.conversations.length === 0;
}
