import { AlertTriangle, RefreshCw } from 'lucide-react';
import { ConstraintsStrip } from './ConstraintsStrip';
import { ChatMessage } from './ChatMessage';
import type { OrderStreamState } from '../../api/order-stream';
import { Button } from '../ui';
import type {
  CartDto,
  ChatTurnDto,
  CheckoutPhase,
  DishSuggestionDto,
  OrderDto,
  PreviewDisplayDto,
  ProfileDto,
  ShoppingConstraintsDto,
} from '../../types/contracts';

export interface ActiveChatViewProps {
  profile: ProfileDto;
  constraints?: ShoppingConstraintsDto;
  turns: ChatTurnDto[];
  accountInitial: string;
  cart: CartDto;
  checkoutPhase: CheckoutPhase;
  activePreview: PreviewDisplayDto | null;
  recoveryPreviewId?: string;
  knownOrdersById: Record<string, OrderDto>;
  orderStreamStates?: Record<string, OrderStreamState>;
  refreshingOrderId: string | null;
  cancellingOrderId: string | null;
  hasEarlierTurns?: boolean;
  loadingEarlier?: boolean;
  actionsDisabled?: boolean;
  onLoadEarlier?: () => void;
  onEditPreferences: () => void;
  onAddSuggestion: (dish: DishSuggestionDto) => void;
  onConfirmPreview: (preview: PreviewDisplayDto) => void;
  onRejectPreview: (preview: PreviewDisplayDto) => void;
  onRequestFreshReview: () => void;
  onClearBasket?: () => Promise<void> | void;
  onUseDemoAddress?: () => Promise<void>;
  onRecoverPlacement: (previewId: string) => void;
  onRefreshOrder: (orderId: string) => void;
  onCancelOrder: (orderId: string) => void;
  synthesisSupported?: boolean;
  speakingKey?: string | null;
  onToggleSpeak?: (key: string, text: string) => void;
}

export function ActiveChatView({
  profile,
  constraints,
  turns,
  accountInitial,
  cart,
  checkoutPhase,
  activePreview,
  recoveryPreviewId,
  knownOrdersById,
  orderStreamStates = {},
  refreshingOrderId,
  cancellingOrderId,
  hasEarlierTurns = false,
  loadingEarlier = false,
  actionsDisabled = false,
  onLoadEarlier,
  onEditPreferences,
  onAddSuggestion,
  onConfirmPreview,
  onRejectPreview,
  onRequestFreshReview,
  onClearBasket,
  onUseDemoAddress,
  onRecoverPlacement,
  onRefreshOrder,
  onCancelOrder,
  synthesisSupported = false,
  speakingKey = null,
  onToggleSpeak,
}: ActiveChatViewProps) {
  const previews = turns.flatMap((turn) => turn.events.flatMap(({ event }) =>
    event.type === 'preview' || event.type === 'high_value_approval' ? [event.preview] : []));
  const latestPromptId = previews.at(-1)?.prompt_id;
  return (
    <div className="chat-inner">
      <ConstraintsStrip
        profile={profile}
        constraints={constraints}
        onEdit={onEditPreferences}
      />

      {hasEarlierTurns && onLoadEarlier && (
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <Button
            variant="secondary"
            size="sm"
            disabled={loadingEarlier}
            onClick={onLoadEarlier}
          >
            {loadingEarlier ? 'Loading earlier messages…' : 'Load earlier messages'}
          </Button>
        </div>
      )}

      {turns.map((turn) => (
        <ChatMessage
          key={turn.message_id}
          turn={turn}
          profile={profile}
          accountInitial={accountInitial}
          cart={cart}
          checkoutPhase={checkoutPhase}
          activePreview={activePreview}
          latestPromptId={latestPromptId}
          knownOrdersById={knownOrdersById}
          orderStreamStates={orderStreamStates}
          refreshingOrderId={refreshingOrderId}
          cancellingOrderId={cancellingOrderId}
          actionsDisabled={actionsDisabled}
          onAddSuggestion={onAddSuggestion}
          onConfirmPreview={onConfirmPreview}
          onRejectPreview={onRejectPreview}
          onRequestFreshReview={recoveryPreviewId ? undefined : onRequestFreshReview}
          onClearBasket={onClearBasket}
          onUseDemoAddress={onUseDemoAddress}
          onEditPreferences={onEditPreferences}
          onRefreshOrder={onRefreshOrder}
          onCancelOrder={onCancelOrder}
          synthesisSupported={synthesisSupported}
          speakingKey={speakingKey}
          onToggleSpeak={onToggleSpeak}
        />
      ))}

      {recoveryPreviewId && (
        <div
          className="inline-banner inline-banner--warn"
          role="alert"
          style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flex: '1 1 220px' }}>
            <AlertTriangle size={16} strokeWidth={2.2} style={{ flexShrink: 0 }} />
            <span>
              The previous checkout placement outcome is uncertain. Recover it before placing a new order.
            </span>
          </span>
          <Button variant="haldi" size="sm" disabled={actionsDisabled}
            onClick={() => onRecoverPlacement(recoveryPreviewId)}>
            <RefreshCw size={14} strokeWidth={2.3} aria-hidden="true" />
            <span>Recover order status</span>
          </Button>
        </div>
      )}
    </div>
  );
}
