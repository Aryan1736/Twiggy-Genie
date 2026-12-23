import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Link2,
  LogOut,
  Minus,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  UserMinus,
  XCircle,
} from 'lucide-react';
import type {
  GroupBasketSnapshot,
  GroupConfirmationRequired,
  GroupOrderSnapshot,
  GroupPreviewSnapshot,
  GroupSnapshot,
} from '../../../../shared/group.ts';
import { ApiClientError } from '../../api/client';
import { groupApi, type GroupMenuDishDto } from '../../api/group-client';
import { GroupStreamManager, type GroupStreamState } from '../../api/group-stream';
import { buildInvitationUrl } from '../../utils/group-invite';
import { formatInr } from '../../utils/format';
import { Badge, Button, Card } from '../ui';

export interface GroupWorkspaceProps {
  groupId: string;
  currentUserId: string;
  onBack: () => void;
  onAuthExpired: () => void;
}

const streamLabel: Record<GroupStreamState, string> = {
  idle: 'Offline',
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  paused: 'Live updates paused',
};

export function GroupWorkspace({ groupId, currentUserId, onBack, onAuthExpired }: GroupWorkspaceProps) {
  const [group, setGroup] = useState<GroupSnapshot | null>(null);
  const [basket, setBasket] = useState<GroupBasketSnapshot | null>(null);
  const [menu, setMenu] = useState<GroupMenuDishDto[]>([]);
  const [order, setOrder] = useState<GroupOrderSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [streamState, setStreamState] = useState<GroupStreamState>('idle');
  const [mobileTab, setMobileTab] = useState<'menu' | 'basket'>('menu');

  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ tone: 'error' | 'warn' | 'info'; message: string } | null>(null);

  // Ephemeral in-memory invitation link (returned only once by backend).
  const [issuedInviteUrl, setIssuedInviteUrl] = useState<string | null>(null);
  const [issuedInviteExpires, setIssuedInviteExpires] = useState<string | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);

  // Ephemeral in-memory checkout credentials (never stored in URL/localStorage/sessionStorage).
  const [preview, setPreview] = useState<GroupPreviewSnapshot | null>(null);
  const [challenge, setChallenge] = useState<GroupConfirmationRequired | null>(null);
  const [uncertainCheckout, setUncertainCheckout] = useState(false);

  const mountedRef = useRef(true);
  const activeGroupRef = useRef(groupId);
  activeGroupRef.current = groupId;
  const busyRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamRef = useRef<GroupStreamManager | null>(null);

  const clearPendingCheckout = useCallback(() => {
    setPreview(null);
    setChallenge(null);
    setUncertainCheckout(false);
  }, []);

  const refreshAll = useCallback(async (showSpinner = false) => {
    const targetId = groupId;
    if (showSpinner) setLoading(true);
    try {
      const [g, b, m] = await Promise.all([
        groupApi.get(targetId),
        groupApi.getBasket(targetId),
        groupApi.getMenu(targetId),
      ]);
      if (!mountedRef.current || activeGroupRef.current !== targetId) return;
      setGroup(g);
      setBasket(b);
      setMenu(m.dishes);
      if (g.status === 'PLACED') {
        try {
          const placedOrder = await groupApi.getOrder(targetId);
          if (mountedRef.current && activeGroupRef.current === targetId) setOrder(placedOrder);
        } catch (err) {
          if (err instanceof ApiClientError && err.status === 401) {
            onAuthExpired();
            return;
          }
        }
      } else {
        setOrder(null);
      }
      if (g.status !== 'OPEN') {
        clearPendingCheckout();
      }
    } catch (err) {
      if (!mountedRef.current || activeGroupRef.current !== targetId) return;
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      if (err instanceof ApiClientError && (err.status === 404 || err.status === 403)) {
        setBanner({ tone: 'error', message: 'You no longer have access to this group.' });
        setGroup(null);
        setBasket(null);
        clearPendingCheckout();
        return;
      }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not load group.' });
    } finally {
      if (mountedRef.current && activeGroupRef.current === targetId && showSpinner) setLoading(false);
    }
  }, [clearPendingCheckout, groupId, onAuthExpired]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshAll(false);
    }, 150);
  }, [refreshAll]);

  useEffect(() => {
    mountedRef.current = true;
    clearPendingCheckout();
    setIssuedInviteUrl(null);
    setIssuedInviteExpires(null);
    setBanner(null);
    void refreshAll(true);

    const manager = new GroupStreamManager({
      onFrame: () => scheduleRefresh(),
      onStateChange: (state) => {
        if (mountedRef.current) setStreamState(state);
      },
      onAuthExpired: () => {
        if (mountedRef.current) onAuthExpired();
      },
      onAccessRevoked: () => {
        if (!mountedRef.current) return;
        setBanner({ tone: 'error', message: 'Your access to this group was removed or expired.' });
        setGroup(null);
        setBasket(null);
        clearPendingCheckout();
      },
    });
    streamRef.current = manager;
    manager.connect(groupId);

    return () => {
      mountedRef.current = false;
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      manager.reset();
      streamRef.current = null;
    };
  }, [clearPendingCheckout, groupId, onAuthExpired, refreshAll, scheduleRefresh]);

  const handleBasketMutation = async (fn: () => Promise<GroupBasketSnapshot>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setBanner(null);
    try {
      const next = await fn();
      if (!mountedRef.current || activeGroupRef.current !== groupId) return;
      setBasket(next);
      setGroup((prev) => prev && prev.id === groupId ? { ...prev, revision: next.revision, status: next.status } : prev);
      clearPendingCheckout();
    } catch (err) {
      if (!mountedRef.current || activeGroupRef.current !== groupId) return;
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      if (err instanceof ApiClientError && err.code === 'REVISION_CONFLICT') {
        setBanner({ tone: 'warn', message: 'The group changed. Basket refreshed — review and try again.' });
        clearPendingCheckout();
        await refreshAll(false);
        return;
      }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not update basket.' });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleIssueInvite = async () => {
    if (busy) return;
    setBusy(true);
    setCopiedInvite(false);
    setBanner(null);
    try {
      const issued = await groupApi.issueInvitation(groupId);
      if (!mountedRef.current) return;
      setIssuedInviteUrl(buildInvitationUrl(window.location.origin, issued.invitation.share_path));
      setIssuedInviteExpires(issued.invitation.expires_at);
      setBanner({ tone: 'info', message: 'New invite link generated. Any previous link is now invalid.' });
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not generate invite.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!issuedInviteUrl) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(issuedInviteUrl);
      setCopiedInvite(true);
    } catch {
      setBanner({ tone: 'warn', message: 'Could not copy automatically. Select and copy the link manually.' });
    }
  };

  const handleRevokeInvites = async () => {
    if (busy || !window.confirm('Revoke all active invitation links for this group?')) return;
    setBusy(true);
    setBanner(null);
    try {
      await groupApi.revokeInvitations(groupId);
      if (!mountedRef.current) return;
      setIssuedInviteUrl(null);
      setIssuedInviteExpires(null);
      setBanner({ tone: 'info', message: 'All active invitation links have been revoked.' });
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not revoke invites.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleLeave = async () => {
    if (busy || !window.confirm('Leave this group? Your pending contributions will be removed.')) return;
    setBusy(true);
    try {
      await groupApi.leave(groupId);
      onBack();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not leave group.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRemoveMember = async (memberId: string, label: string) => {
    if (busy || !window.confirm(`Remove ${label}? Their pending contributions will be deleted.`)) return;
    setBusy(true);
    setBanner(null);
    try {
      const updated = await groupApi.removeMember(groupId, memberId);
      if (!mountedRef.current) return;
      setGroup(updated);
      clearPendingCheckout();
      await refreshAll(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not remove member.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCancelGroup = async () => {
    if (busy || !window.confirm('Cancel this group order? Invitations will be revoked and it cannot be reopened.')) return;
    setBusy(true);
    setBanner(null);
    try {
      const updated = await groupApi.cancel(groupId);
      if (!mountedRef.current) return;
      setGroup(updated);
      setIssuedInviteUrl(null);
      clearPendingCheckout();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not cancel group.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handlePreview = async () => {
    if (busy) return;
    setBusy(true);
    setBanner(null);
    clearPendingCheckout();
    try {
      const p = await groupApi.preview(groupId);
      if (!mountedRef.current) return;
      setPreview(p);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not preview group order.' });
      await refreshAll(false);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleConfirmCheckout = async (confirmationId: string, isStageTwo: boolean) => {
    // Synchronous guard prevents same-tick double-clicks from submitting both stages.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setBanner(null);
    try {
      const res = await groupApi.checkout(groupId, confirmationId);
      if (!mountedRef.current || activeGroupRef.current !== groupId) return;
      if (res.kind === 'challenge') {
        // Never auto-submit stage 2 — require a separate deliberate click.
        setChallenge(res.challenge);
      } else {
        clearPendingCheckout();
        setOrder(res.order);
        await refreshAll(false);
      }
    } catch (err) {
      if (!mountedRef.current || activeGroupRef.current !== groupId) return;
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      if (err instanceof ApiClientError && err.code === 'PREVIEW_USED') {
        const orderId = (err.details as { order_id?: string } | undefined)?.order_id;
        clearPendingCheckout();
        if (orderId) {
          setBanner({ tone: 'info', message: 'Order was already placed. Showing the latest status.' });
          await refreshAll(false);
        } else {
          setBanner({ tone: 'warn', message: 'Approval already used. Request a fresh preview.' });
        }
        return;
      }
      if (err instanceof ApiClientError && (err.code === 'PREVIEW_STALE' || err.code === 'PREVIEW_EXPIRED')) {
        clearPendingCheckout();
        setBanner({ tone: 'warn', message: 'Preview is no longer valid. Refresh and request a fresh preview.' });
        await refreshAll(false);
        return;
      }
      if (isStageTwo || !(err instanceof ApiClientError)) {
        setUncertainCheckout(true);
        setBanner({ tone: 'warn', message: 'Outcome uncertain. Refresh to check whether the order was placed before retrying.' });
        return;
      }
      setBanner({ tone: 'error', message: err.message });
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleCancelOrder = async () => {
    if (busy || !window.confirm('Cancel this placed group order? This cannot be undone.')) return;
    setBusy(true);
    setBanner(null);
    try {
      const cancelled = await groupApi.cancelOrder(groupId);
      if (!mountedRef.current) return;
      setOrder(cancelled);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) { onAuthExpired(); return; }
      setBanner({ tone: 'error', message: err instanceof ApiClientError ? err.message : 'Could not cancel order.' });
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  if (loading && !group) {
    return (
      <div className="group-page">
        <div className="skeleton" style={{ height: '48px' }} />
        <div className="skeleton" style={{ height: '240px' }} />
      </div>
    );
  }

  if (!group) {
    return (
      <div className="group-page">
        {banner && (
          <div className="inline-banner inline-banner--error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            <span>{banner.message}</span>
          </div>
        )}
        <div>
          <Button variant="secondary" onClick={onBack}>
            <ArrowLeft size={16} aria-hidden="true" /> Back to Group orders
          </Button>
        </div>
      </div>
    );
  }

  const isHost = group.my_role === 'HOST';
  const isOpen = group.status === 'OPEN';
  const myItemsByDish = new Map(
    (basket?.items ?? []).filter((i) => i.user_id === currentUserId).map((i) => [i.dish_id, i])
  );

  return (
    <div className="group-page">
      <div className="group-header-row">
        <div>
          <Button variant="ghost" size="sm" onClick={onBack} style={{ paddingLeft: 0, marginBottom: '6px' }}>
            <ArrowLeft size={15} aria-hidden="true" /> All group orders
          </Button>
          <h1 className="group-title">{group.name ?? group.restaurant.name}</h1>
          <p className="group-subtitle">
            {group.restaurant.name} · {group.restaurant.cuisine} · {group.restaurant.city} · Rev{' '}
            <span className="mono">{group.revision}</span>
          </p>
        </div>

        <div className="group-actions">
          <Badge tone={
            order
              ? (order.status === 'DELIVERED' ? 'mint' : order.status === 'CANCELLED' ? 'neutral' : 'haldi')
              : (isOpen ? 'mint' : group.status === 'PLACED' ? 'haldi' : 'neutral')
          }>
            {order ? order.status.replaceAll('_', ' ') : group.status}
          </Badge>
          <span
            className={`group-live-pill ${
              streamState === 'live'
                ? ''
                : streamState === 'paused'
                  ? 'group-live-pill--paused'
                  : 'group-live-pill--warn'
            }`}
            role="status"
            aria-live="polite"
          >
            {streamLabel[streamState]}
          </span>
          <Button variant="secondary" size="sm" onClick={() => { void refreshAll(false); streamRef.current?.connect(groupId); }}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
          </Button>
        </div>
      </div>

      {banner && (
        <div
          role={banner.tone === 'error' ? 'alert' : 'status'}
          className={`inline-banner ${banner.tone === 'error' ? 'inline-banner--error' : 'inline-banner--warn'}`}
        >
          {banner.tone === 'error' ? <AlertCircle size={16} aria-hidden="true" /> : <AlertTriangle size={16} aria-hidden="true" />}
          <span>{banner.message}</span>
        </div>
      )}

      {/* Members & host controls */}
      <Card>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div className="group-header-row" style={{ alignItems: 'center' }}>
            <strong style={{ fontFamily: 'var(--font-display)', fontSize: '16px' }}>
              Members ({group.member_count}/{group.max_members})
            </strong>
            <div className="group-actions">
              {isHost && isOpen && (
                <>
                  <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleIssueInvite()}>
                    <Link2 size={14} aria-hidden="true" /> {issuedInviteUrl ? 'Rotate invite' : 'Generate invite'}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void handleRevokeInvites()}>
                    Revoke invites
                  </Button>
                  <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleCancelGroup()}>
                    <XCircle size={14} aria-hidden="true" /> Cancel group
                  </Button>
                </>
              )}
              {!isHost && isOpen && (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleLeave()}>
                  <LogOut size={14} aria-hidden="true" /> Leave group
                </Button>
              )}
            </div>
          </div>

          <div className="group-member-list">
            {group.members.map((m) => {
              const isMe = m.user_id === currentUserId;
              const initial = m.role === 'HOST' ? 'H' : m.display_name.slice(-1);
              return (
                <span key={m.user_id} className="group-member-chip">
                  <span className={`group-avatar ${m.role === 'HOST' ? 'group-avatar--host' : isMe ? 'group-avatar--me' : ''}`}>
                    {initial}
                  </span>
                  <span>
                    {m.display_name}
                    {isMe ? ' (you)' : ''}
                  </span>
                  {isHost && isOpen && m.role !== 'HOST' && (
                    <button
                      type="button"
                      aria-label={`Remove ${m.display_name}`}
                      disabled={busy}
                      onClick={() => void handleRemoveMember(m.user_id, m.display_name)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px', display: 'inline-flex', color: 'var(--color-danger)' }}
                    >
                      <UserMinus size={14} aria-hidden="true" />
                    </button>
                  )}
                </span>
              );
            })}
          </div>

          {isHost && issuedInviteUrl && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div className="group-invite-url">{issuedInviteUrl}</div>
              <div className="group-actions">
                <Button variant="haldi" size="sm" onClick={() => void handleCopyInvite()}>
                  {copiedInvite ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {copiedInvite ? 'Copied!' : 'Copy invite link'}
                </Button>
                {issuedInviteExpires && (
                  <span className="group-subtitle">
                    Shown once · expires {new Date(issuedInviteExpires).toLocaleString()}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      </Card>

      {/* Placed Group Order Tracking */}
      {order && (
        <Card variant="shadow">
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="group-header-row" style={{ alignItems: 'center' }}>
              <div>
                <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '20px', fontWeight: 800 }}>
                  Group order · {order.status.replaceAll('_', ' ')}
                </h2>
                <p className="group-subtitle">
                  {order.restaurant_name} · Total {formatInr(order.total)}
                  {!['DELIVERED', 'CANCELLED'].includes(order.status) && ` · ETA ${order.eta_minutes} min (simulated)`}
                  {['DELIVERED', 'CANCELLED'].includes(order.status) && ' · Simulated delivery'}
                </p>
                {order.address && (
                  <p className="group-subtitle">
                    {order.status === 'DELIVERED'
                      ? `Delivered to: ${order.address}`
                      : order.status === 'CANCELLED'
                        ? `Delivery address: ${order.address}`
                        : `Delivering to: ${order.address}`}
                  </p>
                )}
              </div>
              {isHost && ['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status) && (
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleCancelOrder()}>
                  Cancel order
                </Button>
              )}
            </div>

            <div className="group-basket-list">
              {order.contributions.map((c) => (
                <div key={`${c.user_id}:${c.dish_id}`} className="group-dish-row">
                  <div className="group-dish-info">
                    <span className="group-dish-name">{c.dish_name} × {c.quantity}</span>
                    <span className="group-dish-meta">{c.display_label}</span>
                  </div>
                  <strong className="mono">{formatInr(c.line_total)}</strong>
                </div>
              ))}
            </div>
          </div>
        </Card>
      )}

      {/* Host Checkout Review / Two-Stage Approval */}
      {isHost && isOpen && preview && (
        <div className="group-approval-box" role="region" aria-label="Group checkout approval">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ShieldAlert size={20} strokeWidth={2.4} aria-hidden="true" />
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', fontWeight: 800 }}>
              {challenge ? 'Final approval required (Stage 2 of 2)' : 'Review group order'}
            </h2>
          </div>
          <p className="group-subtitle">
            Total: <strong>{formatInr(challenge ? challenge.total : preview.total)}</strong> · Delivery:{' '}
            <strong>{preview.address}</strong> · Expires{' '}
            {new Date(challenge ? challenge.expires_at : preview.expires_at).toLocaleTimeString()}
          </p>
          {preview.confirmations_required === 2 && !challenge && (
            <p className="group-subtitle">
              Orders above ₹2,000 require two separate explicit confirmations.
            </p>
          )}
          <div className="group-actions">
            {!challenge ? (
              <Button
                variant="primary"
                disabled={busy || uncertainCheckout}
                onClick={() => void handleConfirmCheckout(preview.confirmation_id, false)}
              >
                {preview.confirmations_required === 2 ? 'Confirm stage 1 of 2' : `Place group order (${formatInr(preview.total)})`}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={busy || uncertainCheckout}
                onClick={() => void handleConfirmCheckout(challenge.confirmation_id, true)}
              >
                Confirm final placement ({formatInr(challenge.total)})
              </Button>
            )}
            <Button variant="secondary" disabled={busy} onClick={clearPendingCheckout}>
              Cancel review
            </Button>
          </div>
        </div>
      )}

      {/* Open Group: Menu + Collaborative Basket */}
      {isOpen && basket && (
        <>
          <div className="group-mobile-tabs" role="tablist" aria-label="Group workspace view">
            <Button
              variant={mobileTab === 'menu' ? 'primary' : 'secondary'}
              size="sm"
              role="tab"
              aria-selected={mobileTab === 'menu'}
              onClick={() => setMobileTab('menu')}
            >
              Menu ({menu.length})
            </Button>
            <Button
              variant={mobileTab === 'basket' ? 'primary' : 'secondary'}
              size="sm"
              role="tab"
              aria-selected={mobileTab === 'basket'}
              onClick={() => setMobileTab('basket')}
            >
              Basket ({basket.item_count}) · {formatInr(basket.total)}
            </Button>
          </div>

          <div className="group-workspace-grid">
            <Card className={mobileTab !== 'menu' ? 'group-panel--hidden-mobile' : ''}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', fontWeight: 800 }}>
                  Menu for your profile
                </h2>
                <p className="group-subtitle">
                  Filtered by your saved diet and allergen labels. Catalogue metadata cannot
                  guarantee absence of cross-contact.
                </p>
                <div className="group-menu-list">
                  {menu.length === 0 ? (
                    <p className="group-subtitle">No dishes at this restaurant match your saved restrictions.</p>
                  ) : (
                    menu.map((dish) => {
                      const mine = myItemsByDish.get(dish.id);
                      return (
                        <div key={dish.id} className="group-dish-row">
                          <div className="group-dish-info">
                            <span className="group-dish-name">{dish.name}</span>
                            <span className="group-dish-meta">
                              <span>{dish.veg_type}</span>
                              {dish.jain_friendly && <span>Jain</span>}
                              <span>Spice {dish.spice_level}/5</span>
                              <span className="mono">{formatInr(dish.price)}</span>
                            </span>
                          </div>
                          {mine ? (
                            <div className="group-qty-controls">
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                aria-label={`Decrease ${dish.name}`}
                                onClick={() =>
                                  void handleBasketMutation(() =>
                                    groupApi.setItemQuantity(groupId, dish.id, {
                                      quantity: mine.quantity - 1,
                                      expected_revision: basket.revision,
                                    })
                                  )
                                }
                              >
                                <Minus size={14} aria-hidden="true" />
                              </Button>
                              <span className="group-qty-value">{mine.quantity}</span>
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={busy}
                                aria-label={`Increase ${dish.name}`}
                                onClick={() =>
                                  void handleBasketMutation(() =>
                                    groupApi.setItemQuantity(groupId, dish.id, {
                                      quantity: mine.quantity + 1,
                                      expected_revision: basket.revision,
                                    })
                                  )
                                }
                              >
                                <Plus size={14} aria-hidden="true" />
                              </Button>
                            </div>
                          ) : (
                            <Button
                              variant="haldi"
                              size="sm"
                              disabled={busy}
                              onClick={() =>
                                void handleBasketMutation(() =>
                                  groupApi.addItem(groupId, {
                                    dish_id: dish.id,
                                    quantity: 1,
                                    expected_revision: basket.revision,
                                  })
                                )
                              }
                            >
                              Add
                            </Button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </Card>

            <Card className={mobileTab !== 'basket' ? 'group-panel--hidden-mobile' : ''}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <div className="group-header-row" style={{ alignItems: 'center' }}>
                  <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '18px', fontWeight: 800 }}>
                    Group basket
                  </h2>
                  {basket.my_summary.item_count > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void handleBasketMutation(() => groupApi.clearOwnItems(groupId, basket.revision))
                      }
                    >
                      <Trash2 size={14} aria-hidden="true" /> Clear my picks
                    </Button>
                  )}
                </div>

                <div className="group-summary-bar">
                  <span>
                    Group total: <strong className="mono">{formatInr(basket.total)}</strong>
                  </span>
                  {basket.group_budget !== null && (
                    <span>
                      Budget: <strong className="mono">{formatInr(basket.group_budget)}</strong> (left{' '}
                      <strong className="mono">{formatInr(basket.remaining_group_budget ?? 0)}</strong>)
                    </span>
                  )}
                </div>

                <div className="group-subtitle">
                  Your subtotal: <strong className="mono">{formatInr(basket.my_summary.subtotal)}</strong>
                  {basket.my_summary.budget !== null && (
                    <> · Your cap: <strong className="mono">{formatInr(basket.my_summary.budget)}</strong></>
                  )}
                </div>

                {basket.warnings.length > 0 && (
                  <div className="inline-banner inline-banner--warn" role="alert">
                    <AlertTriangle size={16} aria-hidden="true" />
                    <span>{basket.warnings[0]?.message}</span>
                  </div>
                )}

                <div className="group-basket-list">
                  {basket.items.length === 0 ? (
                    <p className="group-subtitle">No contributions yet. Add a dish from the menu.</p>
                  ) : (
                    basket.items.map((item) => (
                      <div key={`${item.user_id}:${item.dish_id}`} className="group-dish-row">
                        <div className="group-dish-info">
                          <span className="group-dish-name">{item.dish_name}</span>
                          <span className="group-dish-meta">
                            <span>{item.display_name}{item.user_id === currentUserId ? ' (you)' : ''}</span>
                            <span className="mono">×{item.quantity} · {formatInr(item.line_total)}</span>
                          </span>
                          {!item.eligible && item.issue_message && (
                            <span style={{ fontSize: '12px', color: 'var(--color-danger)', fontWeight: 600 }}>
                              {item.issue_message}
                            </span>
                          )}
                        </div>
                        {item.can_edit && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busy}
                            aria-label={`Remove ${item.dish_name}`}
                            onClick={() =>
                              void handleBasketMutation(() =>
                                groupApi.removeItem(groupId, item.dish_id, basket.revision)
                              )
                            }
                          >
                            <Trash2 size={14} aria-hidden="true" />
                          </Button>
                        )}
                      </div>
                    ))
                  )}
                </div>

                {isHost ? (
                  <Button
                    variant="primary"
                    fullWidth
                    disabled={busy || !basket.checkout_ready || Boolean(preview)}
                    onClick={() => void handlePreview()}
                  >
                    {basket.checkout_ready ? `Review group order (${formatInr(basket.total)})` : 'Resolve items to checkout'}
                  </Button>
                ) : (
                  <p className="group-subtitle" style={{ textAlign: 'center' }}>
                    Waiting for host to review and place the group order.
                  </p>
                )}
              </div>
            </Card>
          </div>
        </>
      )}
    </div>
  );
}
