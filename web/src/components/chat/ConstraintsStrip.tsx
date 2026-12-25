import { Clock, Flame, Leaf, Pencil, ShieldAlert, Wallet } from 'lucide-react';
import { Badge } from '../ui';
import type { ProfileDto, ShoppingConstraintsDto } from '../../types/contracts';

export interface ConstraintsStripProps {
  profile: ProfileDto;
  constraints?: ShoppingConstraintsDto;
  onEdit?: () => void;
}

const DIET_RANK: readonly ProfileDto['diet'][] = ['jain', 'veg', 'eggetarian', 'nonveg'];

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
  const savedDietIdx = DIET_RANK.indexOf(profile.diet);
  const chatDietIdx = constraints?.diet ? DIET_RANK.indexOf(constraints.diet) : savedDietIdx;
  const effectiveDiet = chatDietIdx < savedDietIdx ? constraints!.diet! : profile.diet;
  const dietNarrowedInChat = effectiveDiet !== profile.diet;

  const savedAllergens = new Set<string>(profile.allergens);
  const chatOnlyAllergens = (constraints?.allergens ?? []).filter((a) => !savedAllergens.has(a));
  const allAllergens = [
    ...profile.allergens.map((name) => ({ name, chatOnly: false })),
    ...chatOnlyAllergens.map((name) => ({ name, chatOnly: true })),
  ];

  const effectiveBudget =
    constraints?.shopping_budget ??
    constraints?.total_limit ??
    constraints?.discovery_budget ??
    profile.budget;
  const budgetLabel =
    constraints?.shopping_budget !== undefined || constraints?.total_limit !== undefined
      ? `Budget: ₹${effectiveBudget}`
      : constraints?.discovery_budget !== undefined
        ? `Search: ≤₹${effectiveBudget}`
        : `Budget: ₹${effectiveBudget}`;

  return (
    <section className="constraints-strip" aria-label="Active dietary and budget constraints">
      <div className="constraints-row">
        <Badge tone="mint">
          <Leaf size={14} strokeWidth={2.3} aria-hidden="true" />
          <span>{dietLabel(effectiveDiet)}{dietNarrowedInChat ? ' · chat' : ''}</span>
        </Badge>

        {allAllergens.map(({ name, chatOnly }) => (
          <Badge key={name} tone="peach">
            <ShieldAlert size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>Excludes: {name.replace('_', ' ')}{chatOnly ? ' · chat' : ''}</span>
          </Badge>
        ))}

        {constraints?.unverified_allergy && (
          <Badge tone="danger">
            <ShieldAlert size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>Unverified allergy · paused</span>
          </Badge>
        )}

        {effectiveBudget !== undefined && (
          <Badge tone="yellow">
            <Wallet size={14} strokeWidth={2.2} aria-hidden="true" />
            <span className="tabular-nums">{budgetLabel}</span>
          </Badge>
        )}

        {constraints?.max_dish_price !== undefined && (
          <Badge tone="yellow">
            <span className="tabular-nums">≤₹{constraints.max_dish_price}/dish</span>
          </Badge>
        )}

        {constraints?.max_eta_minutes !== undefined && (
          <Badge tone="neutral">
            <Clock size={13} strokeWidth={2.2} aria-hidden="true" />
            <span className="tabular-nums">≤{constraints.max_eta_minutes} min</span>
          </Badge>
        )}

        {constraints?.min_spice !== undefined && constraints.min_spice >= 3 && (
          <Badge tone="neutral">
            <Flame size={13} strokeWidth={2.2} aria-hidden="true" />
            <span>Spicy {constraints.min_spice}+</span>
          </Badge>
        )}

        {constraints?.exclude_ingredients?.map((ing) => (
          <Badge key={`ing-${ing}`} tone="neutral">
            <span>No {ing}</span>
          </Badge>
        ))}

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

      {(allAllergens.length > 0 || constraints?.unverified_allergy) && (
        <p className="constraints-caveat">
          Filtered by catalogue labels only. Cross-contact cannot be guaranteed.
        </p>
      )}
    </section>
  );
}
