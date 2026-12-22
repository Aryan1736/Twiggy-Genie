import { Leaf, Pencil, ShieldAlert, Wallet } from 'lucide-react';
import { Badge } from '../ui';
import type { ProfileDto, ShoppingConstraintsDto } from '../../types/contracts';

export interface ConstraintsStripProps {
  profile: ProfileDto;
  constraints?: ShoppingConstraintsDto;
  onEdit?: () => void;
}

function dietLabel(diet: ProfileDto['diet']): string {
  switch (diet) {
    case 'veg':
      return 'Veg only';
    case 'jain':
      return 'Jain';
    case 'eggetarian':
      return 'Eggetarian';
    case 'nonveg':
      return 'Non-veg';
  }
}

export function ConstraintsStrip({ profile, constraints, onEdit }: ConstraintsStripProps) {
  const effectiveBudget = constraints?.shopping_budget ?? constraints?.total_limit ?? profile.budget;

  return (
    <section className="constraints-strip" aria-label="Active dietary and budget constraints">
      <div className="constraints-row">
        <Badge tone="mint">
          <Leaf size={14} strokeWidth={2.3} aria-hidden="true" />
          <span>{dietLabel(profile.diet)}</span>
        </Badge>

        {profile.allergens.map((allergen) => (
          <Badge key={allergen} tone="peach">
            <ShieldAlert size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>Excludes: {allergen.replace('_', ' ')}</span>
          </Badge>
        ))}

        {effectiveBudget !== undefined && (
          <Badge tone="yellow">
            <Wallet size={14} strokeWidth={2.2} aria-hidden="true" />
            <span className="tabular-nums">Budget: ₹{effectiveBudget}</span>
          </Badge>
        )}

        {onEdit && (
          <button
            type="button"
            className="badge"
            onClick={onEdit}
            style={{ cursor: 'pointer', minHeight: '30px' }}
          >
            <Pencil size={13} strokeWidth={2.2} aria-hidden="true" />
            <span>Edit</span>
          </button>
        )}
      </div>

      {profile.allergens.length > 0 && (
        <p className="constraints-caveat">
          Filtered by catalogue labels only. Cross-contact cannot be guaranteed.
        </p>
      )}
    </section>
  );
}
