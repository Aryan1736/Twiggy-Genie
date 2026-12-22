import { AlertCircle, HelpCircle, Square, Volume2 } from 'lucide-react';
import { Badge, Mascot } from '../ui';
import { DishSuggestionCard } from './DishSuggestionCard';
import { PreviewCard } from './PreviewCard';
import { OrderTrackingCard } from '../orders/OrderTrackingCard';
import type { OrderStreamState } from '../../api/order-stream';
import { buildTurnSpeechText } from '../../voice/speech';
import { buildToolTraceItems, ToolTrace } from './ToolTrace';
import type {
  CartDto,
  ChatTurnDto,
  CheckoutPhase,
  DishSuggestionDto,
  OrderDto,
  PreviewDisplayDto,
} from '../../types/contracts';

export interface ChatMessageProps {
  turn: ChatTurnDto;
  accountInitial: string;
  cart: CartDto;
  checkoutPhase: CheckoutPhase;
  activePreview: PreviewDisplayDto | null;
  latestPromptId?: string;
  knownOrdersById: Record<string, OrderDto>;
  orderStreamStates?: Record<string, OrderStreamState>;
  refreshingOrderId: string | null;
  cancellingOrderId: string | null;
  actionsDisabled?: boolean;
  onAddSuggestion: (dish: DishSuggestionDto) => void;
  onConfirmPreview: (preview: PreviewDisplayDto) => void;
  onRejectPreview: (preview: PreviewDisplayDto) => void;
  onRequestFreshReview?: () => void;
  onRefreshOrder: (orderId: string) => void;
  onCancelOrder: (orderId: string) => void;
  synthesisSupported?: boolean;
  speakingKey?: string | null;
  onToggleSpeak?: (key: string, text: string) => void;
}

function isPreviewStillActive(
  preview: PreviewDisplayDto,
  activePreview: PreviewDisplayDto | null,
  phase: CheckoutPhase,
  cart: CartDto
): { active: boolean; reason?: string } {
  if (!activePreview) {
    return { active: false, reason: 'This preview has already been resolved or superseded.' };
  }
  if (
    preview.preview_id !== activePreview.preview_id ||
    preview.prompt_id !== activePreview.prompt_id ||
    preview.approval_step !== activePreview.approval_step
  ) {
    return { active: false, reason: 'Superseded by a newer preview or approval step.' };
  }
  const expectedPhase = preview.approval_step === 2 ? 'AWAITING_SECOND' : 'AWAITING_FIRST';
  if (phase !== expectedPhase) {
    return { active: false, reason: 'This approval step is no longer awaiting your response.' };
  }
  if (
    cart.id !== preview.cart.id ||
    cart.version !== preview.cart.version
  ) {
    return {
      active: false,
      reason: 'Your basket changed after this preview. Request a fresh review before confirming.',
    };
  }
  return { active: true };
}

export function ChatMessage({
  turn,
  accountInitial,
  cart,
  checkoutPhase,
  activePreview,
  latestPromptId,
  knownOrdersById,
  orderStreamStates = {},
  refreshingOrderId,
  cancellingOrderId,
  actionsDisabled = false,
  onAddSuggestion,
  onConfirmPreview,
  onRejectPreview,
  onRequestFreshReview,
  onRefreshOrder,
  onCancelOrder,
  synthesisSupported = false,
  speakingKey = null,
  onToggleSpeak,
}: ChatMessageProps) {
  const events = turn.events.map((f) => f.event);
  const traceItems = buildToolTraceItems(events);
  const assistantMessages = events.filter((e) => e.type === 'assistant');
  const clarifications = events.filter((e) => e.type === 'clarification');
  const suggestionEvents = events.filter((e) => e.type === 'suggestions');
  const previewEvents = events.filter((e) => e.type === 'preview' || e.type === 'high_value_approval');
  const orderEvents = events.filter((e) => e.type === 'order');
  const errorEvents = events.filter((e) => e.type === 'error');
  const speechText = buildTurnSpeechText(turn, knownOrdersById);
  const isSpeaking = speakingKey === turn.message_id;
  const canSpeak = Boolean(synthesisSupported && onToggleSpeak && speechText);

  return (
    <div className="chat-thread">
      <div className="msg-row msg-row--user">
        <div className="msg-user-bubble">{turn.message}</div>
        <div className="msg-user-avatar" aria-hidden="true">
          {accountInitial}
        </div>
      </div>

      <div className="msg-row msg-row--genie">
        <Mascot variant="avatar" alt="Genie" />
        <div className="msg-genie-body">
          <div className="msg-meta">
            <span className="msg-genie-name">Genie</span>
            {turn.status === 'processing' && <Badge tone="yellow">Working…</Badge>}
            {canSpeak && speechText && (
              <button
                type="button"
                className={`msg-speak-btn ${isSpeaking ? 'msg-speak-btn--active' : ''}`}
                aria-pressed={isSpeaking}
                aria-label={isSpeaking ? 'Stop reading response aloud' : 'Read response aloud'}
                onClick={() => onToggleSpeak?.(turn.message_id, speechText)}
              >
                {isSpeaking ? (
                  <>
                    <Square size={11} strokeWidth={2.5} fill="currentColor" aria-hidden="true" />
                    <span>Stop</span>
                  </>
                ) : (
                  <>
                    <Volume2 size={13} strokeWidth={2.3} aria-hidden="true" />
                    <span>Read aloud</span>
                  </>
                )}
              </button>
            )}
          </div>

          <ToolTrace items={traceItems} />

          {turn.status === 'processing' &&
            traceItems.length === 0 &&
            assistantMessages.length === 0 && (
              <div className="msg-genie-bubble" aria-live="polite">
                <div className="skeleton" style={{ height: '14px', width: '72%', marginBottom: '8px' }} />
                <div className="skeleton" style={{ height: '14px', width: '48%' }} />
              </div>
            )}

          {assistantMessages.map((msg, idx) => (
            <div className="msg-genie-bubble" key={`assistant-${idx}`}>
              {msg.text}
            </div>
          ))}

          {clarifications.map((clar, idx) => (
            <div
              className="msg-genie-bubble"
              key={`clar-${idx}`}
              style={{
                backgroundColor: 'var(--color-pale-yellow)',
                border: '1.5px solid var(--color-ink)',
                display: 'flex',
                gap: '8px',
                alignItems: 'flex-start',
              }}
            >
              <HelpCircle size={18} strokeWidth={2.2} style={{ flexShrink: 0, marginTop: '2px' }} />
              <span>{clar.text}</span>
            </div>
          ))}

          {suggestionEvents.map((sugg, idx) => (
            <div
              className="suggestions-grid"
              key={`sugg-${idx}`}
              role="list"
              aria-label="Suggested dishes"
            >
              {sugg.dishes.map((dish) => (
                <div role="listitem" key={`${dish.restaurant_id}-${dish.id}`}>
                  <DishSuggestionCard
                    dish={dish}
                    disabled={actionsDisabled}
                    onAdd={onAddSuggestion}
                  />
                </div>
              ))}
            </div>
          ))}

          {previewEvents.map((ev, idx) => {
            const validity = isPreviewStillActive(ev.preview, activePreview, checkoutPhase, cart);
            const latest = ev.preview.prompt_id === latestPromptId;
            const canRequestFresh = latest && checkoutPhase !== 'COMPLETED' && checkoutPhase !== 'REJECTED';
            return (
              <PreviewCard
                key={`preview-${ev.preview.prompt_id}-${idx}`}
                preview={ev.preview}
                isStage2={ev.type === 'high_value_approval' || ev.preview.approval_step === 2}
                isActive={validity.active}
                inactiveReason={latest && checkoutPhase === 'EXPIRED'
                  ? 'This preview has expired. Request a fresh review before confirming.' : validity.reason}
                busy={actionsDisabled}
                onConfirm={onConfirmPreview}
                onReject={onRejectPreview}
                onRequestFreshReview={canRequestFresh ? onRequestFreshReview : undefined}
              />
            );
          })}

          {orderEvents.map((ev, idx) => {
            const liveOrder = knownOrdersById[ev.order.id] ?? ev.order;
            return (
              <OrderTrackingCard
                key={`order-${ev.order.id}-${idx}`}
                order={liveOrder}
                liveState={orderStreamStates[liveOrder.id]}
                refreshing={refreshingOrderId === liveOrder.id}
                cancelBusy={cancellingOrderId === liveOrder.id}
                cancelDisabled={actionsDisabled}
                onRefresh={onRefreshOrder}
                onCancel={onCancelOrder}
              />
            );
          })}

          {errorEvents.map((err, idx) => (
            <div
              className="msg-genie-bubble"
              key={`err-${idx}`}
              role="alert"
              style={{
                backgroundColor: 'var(--color-danger-bg)',
                border: '1.5px solid var(--color-danger)',
                color: 'var(--color-danger)',
                display: 'flex',
                gap: '8px',
                alignItems: 'flex-start',
              }}
            >
              <AlertCircle size={18} strokeWidth={2.2} style={{ flexShrink: 0, marginTop: '2px' }} />
              <div>
                <div style={{ fontWeight: 700 }}>{err.code}</div>
                <div style={{ fontSize: '14px' }}>{err.message}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
