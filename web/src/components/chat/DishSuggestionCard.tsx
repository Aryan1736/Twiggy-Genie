import { Clock, Plus, Store } from 'lucide-react';
import { Button } from '../ui';
import type { DishSuggestionDto } from '../../types/contracts';

export interface DishSuggestionCardProps {
  dish: DishSuggestionDto;
  disabled?: boolean;
  onAdd: (dish: DishSuggestionDto) => void;
}

export function DishSuggestionCard({ dish, disabled = false, onAdd }: DishSuggestionCardProps) {
  return (
    <article className="dish-card dish-card--compact">
      <div className="dish-card-body">
        <div className="dish-card-top">
          <div style={{ minWidth: 0 }}>
            <h3 className="dish-card-name">{dish.name}</h3>
            <div className="dish-card-restaurant">
              <Store size={14} strokeWidth={2.2} aria-hidden="true" />
              <span>{dish.restaurant_name}</span>
            </div>
          </div>
          <span className="dish-card-price-pill tabular-nums">₹{dish.price}</span>
        </div>

        <div className="dish-card-footer">
          <span className="dish-card-eta tabular-nums">
            <Clock size={14} strokeWidth={2.2} aria-hidden="true" />
            <span>~{dish.eta_minutes} min (sim)</span>
          </span>

          <Button
            variant="mint"
            size="sm"
            disabled={disabled}
            onClick={() => onAdd(dish)}
            aria-label={`Add ${dish.name} from ${dish.restaurant_name} for ₹${dish.price}`}
          >
            <Plus size={15} strokeWidth={2.6} aria-hidden="true" />
            <span>Add</span>
          </Button>
        </div>
      </div>
    </article>
  );
}
