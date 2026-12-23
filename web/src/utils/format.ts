import type { Diet, KnownAllergen } from '../types/contracts';

export function formatInr(amount: number): string {
  return `₹${amount.toLocaleString('en-IN')}`;
}

export function formatDiet(diet: Diet): string {
  switch (diet) {
    case 'veg':
      return 'Veg';
    case 'jain':
      return 'Jain';
    case 'eggetarian':
      return 'Eggetarian';
    case 'nonveg':
      return 'Non-veg';
  }
}

export function formatAllergen(allergen: KnownAllergen | string): string {
  return allergen.replace(/_/g, ' ');
}

export function formatConversationDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Conversation';
  return date.toLocaleString('en-IN', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function deriveConversationLabel(firstUserMessage: string | undefined, updatedAt: string): string {
  if (firstUserMessage && firstUserMessage.trim().length > 0) {
    const clean = firstUserMessage.trim();
    return clean.length > 42 ? `${clean.slice(0, 42)}…` : clean;
  }
  return `Chat · ${formatConversationDate(updatedAt)}`;
}

export function accountInitialFromEmail(email?: string): string {
  if (!email || email.trim().length === 0) return 'U';
  return email.trim().charAt(0).toUpperCase();
}

export function createEmptyCart() {
  return {
    id: null,
    version: 0,
    items: [],
    total: 0,
    warnings: [],
  };
}

export function defaultDemoAddress(city: string): string {
  return `Demo Residence, ${city}`;
}

export function isSimulatedDemoAddress(address: string | undefined | null, city?: string): boolean {
  if (!address) return false;
  if (city) return address === defaultDemoAddress(city);
  return address.startsWith('Demo Residence, ');
}

export function formatFriendlyError(code: string, fallback: string): string {
  switch (code) {
    case 'UNAUTHENTICATED':
      return 'Your session has expired. Please sign in again.';
    case 'REGISTRATION_FAILED':
      return 'Could not create this account. Try signing in or using a different email.';
    case 'RATE_LIMITED':
      return 'Too many requests right now. Please wait a moment and try again.';
    case 'CART_CONFLICT':
      return 'Your basket already has dishes from another restaurant. Keep it as is, or clear the basket first if you want to switch.';
    case 'ADDRESS_REQUIRED':
      return 'Add a delivery address (simulated delivery only) before reviewing your order.';
    case 'CHAT_BUSY':
      return 'Genie is busy right now. Please try again in a few seconds.';
    case 'TURN_IN_PROGRESS':
      return 'That message is still being processed. Checking for the latest receipt…';
    case 'MESSAGE_CONFLICT':
      return 'A conflicting request was received for this message ID. Please refresh the conversation.';
    case 'MUTATION_UNCERTAIN':
      return 'Could not confirm the basket change. Refresh your basket before trying again.';
    default:
      return fallback;
  }
}
