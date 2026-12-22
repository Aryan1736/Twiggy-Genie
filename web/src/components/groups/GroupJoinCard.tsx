import { AlertCircle, Users } from 'lucide-react';
import { Button, Card } from '../ui';

export interface GroupJoinCardProps {
  accountEmail?: string;
  joining: boolean;
  error: string | null;
  onJoin: () => void;
  onCancel: () => void;
}

export function GroupJoinCard({ accountEmail, joining, error, onJoin, onCancel }: GroupJoinCardProps) {
  return (
    <Card variant="shadow">
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Users size={22} strokeWidth={2.3} aria-hidden="true" />
          <h2 style={{ fontFamily: 'var(--font-display)', fontSize: '20px', fontWeight: 800 }}>
            Join a group order
          </h2>
        </div>
        <p className="group-subtitle">
          You opened an invitation link. Click <strong>Join group</strong> to join using{' '}
          <strong>{accountEmail ?? 'your signed-in account'}</strong>. The link secret is kept only
          in memory and has been removed from the address bar.
        </p>
        <p className="group-subtitle">
          Joining does not share your email, saved address, personal cart, or private dietary profile
          with other members.
        </p>
        {error && (
          <div className="inline-banner inline-banner--error" role="alert">
            <AlertCircle size={16} strokeWidth={2.2} aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
        <div className="group-actions">
          <Button variant="primary" disabled={joining} onClick={onJoin}>
            {joining ? 'Joining…' : 'Join group'}
          </Button>
          <Button variant="secondary" disabled={joining} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    </Card>
  );
}
