import { useCallback, useEffect, useState } from 'react';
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
  onClearInviteToken: () => void;
  onAuthExpired: () => void;
  onBackToChat: () => void;
}

export function GroupOrdersView({
  currentUserId,
  accountEmail,
  pendingInviteToken,
  onClearInviteToken,
  onAuthExpired,
  onBackToChat,
}: GroupOrdersViewProps) {
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'list' | 'create' | 'workspace'>('list');
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  const loadGroups = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await groupApi.list(20);
      setGroups(res.groups);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        onAuthExpired();
        return;
      }
      setError(err instanceof ApiClientError ? err.message : 'Could not load group orders.');
    } finally {
      setLoading(false);
    }
  }, [onAuthExpired]);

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
          <Button variant="secondary" size="sm" onClick={() => void loadGroups()} disabled={loading}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh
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
        <div className="inline-banner inline-banner--error" role="alert">
          <AlertCircle size={16} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {loading && groups.length === 0 ? (
        <div className="skeleton" style={{ height: '140px' }} />
      ) : groups.length === 0 && mode === 'list' && !pendingInviteToken ? (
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
