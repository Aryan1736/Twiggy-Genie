import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Plus, RefreshCw, Users } from 'lucide-react';
import type { GroupSummary } from '../../../../shared/group.ts';
import { ApiClientError } from '../../api/client';
import { groupApi } from '../../api/group-client';
import { formatInr } from '../../utils/format';
import { Badge, Button, Card, Mascot } from '../ui';
import { GroupCreateForm } from './GroupCreateForm';
import { GroupJoinCard } from './GroupJoinCard';
import { GroupWorkspace } from './GroupWorkspace';

export interface GroupOrdersViewProps {
  currentUserId: string;
  accountEmail?: string;
  pendingInviteToken: string | null;
  initialGroupId?: string | null;
  onClearInitialGroup?: () => void;
  onClearInviteToken: () => void;
  onAuthExpired: () => void;
  onBackToChat: () => void;
}

export function GroupOrdersView({
  currentUserId,
  accountEmail,
  pendingInviteToken,
  initialGroupId,
  onClearInitialGroup,
  onClearInviteToken,
  onAuthExpired,
  onBackToChat,
}: GroupOrdersViewProps) {
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ message: string; rateLimited: boolean; retryAfterSeconds?: number } | null>(null);
  const [retryUntil, setRetryUntil] = useState(0);
  const retryUntilRef = useRef(0);
  const [mode, setMode] = useState<'list' | 'create' | 'workspace'>(() => (initialGroupId ? 'workspace' : 'list'));
  const [activeGroupId, setActiveGroupId] = useState<string | null>(() => initialGroupId ?? null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    if (initialGroupId) {
      setActiveGroupId(initialGroupId);
      setMode('workspace');
      onClearInitialGroup?.();
    }
  }, [initialGroupId, onClearInitialGroup]);

  const loadGroups = useCallback(async () => {
    if (Date.now() < retryUntilRef.current) return;
    setLoading(true);
    setError(null);
    try {
      const res = await groupApi.list(20);
      setGroups(res.groups);
      setHasLoaded(true);
      retryUntilRef.current = 0;
      setRetryUntil(0);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      if (err instanceof ApiClientError && err.status === 429) {
        const waitSec = err.retryAfterSeconds ?? 15;
        const until = Date.now() + Math.min(waitSec, 60) * 1000;
        retryUntilRef.current = until;
        setRetryUntil(until);
        setError({
          rateLimited: true,
          retryAfterSeconds: waitSec,
          message: `Too many requests right now. Please wait ${waitSec}s before trying again.`,
        });
      } else {
        setError({
          rateLimited: false,
          message: err instanceof ApiClientError ? err.message : 'Could not load group orders.',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [onAuthExpired]);

  useEffect(() => {
    if (retryUntil <= Date.now()) return;
    const ms = Math.max(250, retryUntil - Date.now());
    const timer = window.setTimeout(() => {
      retryUntilRef.current = 0;
      setRetryUntil(0);
    }, ms);
    return () => window.clearTimeout(timer);
  }, [retryUntil]);

  useEffect(() => {
    void loadGroups();
  }, [loadGroups]);

  const handleAcceptInvite = async () => {
    if (!pendingInviteToken || joining) return;
    setJoining(true);
    setJoinError(null);
    try {
      const joined = await groupApi.join(pendingInviteToken);
      onClearInviteToken();
      setActiveGroupId(joined.id);
      setMode('workspace');
      void loadGroups();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setJoinError(err instanceof ApiClientError ? err.message : 'Could not join group.');
    } finally {
      setJoining(false);
    }
  };

  if (mode === 'workspace' && activeGroupId) {
    return (
      <GroupWorkspace
        groupId={activeGroupId}
        currentUserId={currentUserId}
        onBack={() => {
          setActiveGroupId(null);
          setMode('list');
          void loadGroups();
        }}
        onAuthExpired={onAuthExpired}
      />
    );
  }

  return (
    <div className="group-page">
      <div className="group-header-row">
        <div>
          <h1 className="group-title" style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Users size={26} strokeWidth={2.4} aria-hidden="true" />
            <span>Group orders</span>
          </h1>
          <p className="group-subtitle">
            Order together from one restaurant. Every member keeps their own picks, diet rules, and
            personal cart separate.
          </p>
        </div>
        <div className="group-actions">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void loadGroups()}
            disabled={loading || retryUntil > Date.now()}
          >
            <RefreshCw size={14} aria-hidden="true" /> {loading ? 'Refreshing…' : 'Refresh'}
          </Button>
          {mode !== 'create' && (
            <Button variant="primary" size="sm" onClick={() => setMode('create')}>
              <Plus size={15} aria-hidden="true" /> Create group
            </Button>
          )}
        </div>
      </div>

      {pendingInviteToken && (
        <GroupJoinCard
          accountEmail={accountEmail}
          joining={joining}
          error={joinError}
          onJoin={() => void handleAcceptInvite()}
          onCancel={() => {
            setJoinError(null);
            onClearInviteToken();
          }}
        />
      )}

      {mode === 'create' && (
        <GroupCreateForm
          onCreated={(created) => {
            setActiveGroupId(created.id);
            setMode('workspace');
            void loadGroups();
          }}
          onCancel={() => setMode('list')}
          onAuthExpired={onAuthExpired}
        />
      )}

      {error && (
        <div className="inline-banner inline-banner--error" role="alert" style={{ flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={16} aria-hidden="true" />
            <span>
              {error.message}
              {hasLoaded && groups.length > 0 ? ' Showing your last loaded group orders.' : ''}
            </span>
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={loading || retryUntil > Date.now()}
            onClick={() => void loadGroups()}
          >
            Retry
          </Button>
        </div>
      )}

      {loading && !hasLoaded ? (
        <div className="skeleton" style={{ height: '140px' }} aria-label="Loading group orders" />
      ) : error && !hasLoaded ? (
        <Card variant="flat">
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: '10px', padding: '16px 8px' }}>
            <AlertCircle size={28} strokeWidth={2.2} aria-hidden="true" />
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '19px', fontWeight: 800 }}>
              {error.rateLimited ? 'Temporarily rate-limited' : 'Could not load group orders'}
            </h2>
            <p className="group-subtitle" style={{ maxWidth: '400px' }}>
              {error.rateLimited
                ? 'Your group orders could not be fetched because the server asked us to slow down. This does not mean you have no group orders.'
                : 'A request error occurred while loading your group orders. Please try again.'}
            </p>
            <Button
              variant="secondary"
              size="sm"
              disabled={loading || retryUntil > Date.now()}
              onClick={() => void loadGroups()}
            >
              <RefreshCw size={14} aria-hidden="true" /> Retry
            </Button>
          </div>
        </Card>
      ) : hasLoaded && groups.length === 0 && mode === 'list' && !pendingInviteToken ? (
        <Card variant="shadow">
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', gap: '12px', padding: '16px 8px' }}>
            <Mascot variant="hero" alt="" />
            <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '20px', fontWeight: 800 }}>
              No group orders yet
            </h2>
            <p className="group-subtitle" style={{ maxWidth: '400px' }}>
              Start a group order, share the link with friends, and let everyone add their own
              dishes with live updates.
            </p>
            <div className="group-actions">
              <Button variant="primary" onClick={() => setMode('create')}>
                <Plus size={16} aria-hidden="true" /> Create your first group
              </Button>
              <Button variant="secondary" onClick={onBackToChat}>
                Back to Ask Genie
              </Button>
            </div>
          </div>
        </Card>
      ) : (
        <div className="group-grid">
          {groups.map((g) => (
            <Card key={g.id}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div className="group-header-row" style={{ alignItems: 'center' }}>
                  <strong style={{ fontFamily: 'var(--font-display)', fontSize: '17px', overflowWrap: 'anywhere' }}>
                    {g.name ?? g.restaurant.name}
                  </strong>
                  <Badge tone={g.status === 'OPEN' ? 'mint' : g.status === 'PLACED' ? 'haldi' : 'neutral'}>
                    {g.status}
                  </Badge>
                </div>
                <p className="group-subtitle">
                  {g.restaurant.name} · {g.restaurant.city}
                </p>
                <p className="group-subtitle">
                  Role: <strong>{g.my_role}</strong> · {g.member_count}/{g.max_members} members
                  {g.budget !== null ? ` · Budget ${formatInr(g.budget)}` : ''}
                </p>
                <div>
                  <Button
                    variant={g.status === 'OPEN' ? 'haldi' : 'secondary'}
                    size="sm"
                    fullWidth
                    onClick={() => {
                      setActiveGroupId(g.id);
                      setMode('workspace');
                    }}
                  >
                    {g.status === 'OPEN' ? 'Open group' : 'View summary'}
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
