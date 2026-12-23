import {
  Compass,
  HelpCircle,
  MessageCircle,
  MessageSquare,
  Package,
  Plus,
  Settings,
  Users,
} from 'lucide-react';
import { Button, Mascot } from '../ui';
import type { ProfileDto } from '../../types/contracts';
import { formatAllergen, formatDiet } from '../../utils/format';

export type NavSection = 'chat' | 'explore' | 'groups' | 'orders' | 'preferences' | 'about';

export interface SidebarConversationItem {
  id: string;
  label: string;
}

export interface SidebarProps {
  activeSection: NavSection;
  activeConversationId: string | null;
  conversations: SidebarConversationItem[];
  conversationsLoading?: boolean;
  switchingDisabled?: boolean;
  hasMoreConversations?: boolean;
  profile: ProfileDto;
  showMascot?: boolean;
  unreadOrders?: boolean;
  onNewCraving: () => void;
  onNavigate: (section: NavSection) => void;
  onSelectConversation: (id: string) => void;
  onLoadMoreConversations?: () => void;
}

export function Sidebar({
  activeSection,
  activeConversationId,
  conversations,
  conversationsLoading = false,
  switchingDisabled = false,
  hasMoreConversations = false,
  profile,
  showMascot = true,
  unreadOrders = false,
  onNewCraving,
  onNavigate,
  onSelectConversation,
  onLoadMoreConversations,
}: SidebarProps) {
  const allergenSummary =
    profile.allergens.length > 0
      ? `No ${profile.allergens.map(formatAllergen).join(', ')}`
      : null;
  const prefSubLabel = [formatDiet(profile.diet), allergenSummary].filter(Boolean).join(' · ');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px', flex: 1, minHeight: 0 }}>
      <Button variant="primary" fullWidth disabled={switchingDisabled} onClick={onNewCraving}>
        <Plus size={18} strokeWidth={2.6} aria-hidden="true" />
        <span>New craving</span>
      </Button>

      <nav className="sidebar-nav" aria-label="Main navigation">
        <button
          type="button"
          className={`nav-item ${activeSection === 'chat' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'chat' ? 'page' : undefined}
          onClick={() => onNavigate('chat')}
        >
          <MessageCircle size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">Ask Genie</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeSection === 'explore' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'explore' ? 'page' : undefined}
          onClick={() => onNavigate('explore')}
        >
          <Compass size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">Explore food</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeSection === 'groups' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'groups' ? 'page' : undefined}
          onClick={() => onNavigate('groups')}
        >
          <Users size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">Group orders</span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeSection === 'orders' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'orders' ? 'page' : undefined}
          onClick={() => onNavigate('orders')}
        >
          <Package size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">Orders</span>
          {unreadOrders && <span className="nav-unread-dot" aria-label="Order update available" />}
        </button>
      </nav>

      <div className="sidebar-section">
        <div className="sidebar-section-title">Recent cravings</div>
        <div className="recent-list">
          {conversationsLoading && conversations.length === 0 && (
            <div style={{ padding: '6px 8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div className="skeleton" style={{ height: '14px', width: '80%' }} />
              <div className="skeleton" style={{ height: '14px', width: '65%' }} />
            </div>
          )}

          {!conversationsLoading && conversations.length === 0 && (
            <p style={{ fontSize: '13px', color: 'var(--color-muted-ink)', padding: '6px 8px' }}>
              No conversations yet. Start a craving!
            </p>
          )}

          {conversations.map((conv) => (
            <button
              key={conv.id}
              type="button"
              disabled={switchingDisabled}
              className={`recent-item ${
                activeSection === 'chat' && activeConversationId === conv.id
                  ? 'recent-item--active'
                  : ''
              }`}
              onClick={() => onSelectConversation(conv.id)}
            >
              <MessageSquare
                size={16}
                strokeWidth={2}
                aria-hidden="true"
                style={{ flexShrink: 0, marginTop: '2px', color: 'var(--color-muted-ink)' }}
              />
              <span className="recent-item-text">{conv.label}</span>
            </button>
          ))}

          {hasMoreConversations && onLoadMoreConversations && (
            <Button
              variant="ghost"
              size="sm"
              fullWidth
              disabled={conversationsLoading}
              onClick={onLoadMoreConversations}
            >
              {conversationsLoading ? 'Loading…' : 'Load older'}
            </Button>
          )}
        </div>
      </div>

      <div className="sidebar-section">
        <button
          type="button"
          className={`nav-item ${activeSection === 'preferences' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'preferences' ? 'page' : undefined}
          onClick={() => onNavigate('preferences')}
        >
          <Settings size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">
            <span>Preferences</span>
            <span className="nav-item-sub">{prefSubLabel}</span>
          </span>
        </button>

        <button
          type="button"
          className={`nav-item ${activeSection === 'about' ? 'nav-item--active' : ''}`}
          aria-current={activeSection === 'about' ? 'page' : undefined}
          onClick={() => onNavigate('about')}
        >
          <HelpCircle size={20} strokeWidth={2.1} aria-hidden="true" />
          <span className="nav-item-label">Help &amp; about</span>
        </button>
      </div>

      {showMascot && (
        <div className="sidebar-mascot-footer" aria-hidden="true">
          <Mascot variant="sidebar" alt="" />
          <div className="mascot-speech-chip">Tell me your cravings and I&apos;ll help sort dinner!</div>
        </div>
      )}
    </div>
  );
}
