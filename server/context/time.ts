import type { MealPeriod } from '../../shared/context.ts';

export const CONTEXT_TIMEZONE = 'Asia/Kolkata' as const;

export interface TimeContext {
  mealPeriod: MealPeriod;
  mealLabel: string;
  greeting: string;
  hour: number;
  minute: number;
  timezone: typeof CONTEXT_TIMEZONE;
}

const istFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: CONTEXT_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * Exact Asia/Kolkata meal period boundaries (recommendation heuristics only,
 * never used to infer restaurant operating hours):
 * - Breakfast:        05:00–10:59
 * - Lunch:            11:00–14:59
 * - Afternoon snacks: 15:00–17:59
 * - Dinner:           18:00–22:59
 * - Late-night:       23:00–04:59
 */
export function mealPeriodForHour(hour: number): MealPeriod {
  if (hour >= 5 && hour <= 10) return 'breakfast';
  if (hour >= 11 && hour <= 14) return 'lunch';
  if (hour >= 15 && hour <= 17) return 'afternoon_snack';
  if (hour >= 18 && hour <= 22) return 'dinner';
  return 'late_night';
}

export function mealLabelForPeriod(period: MealPeriod): string {
  switch (period) {
    case 'breakfast': return 'Breakfast';
    case 'lunch': return 'Lunch';
    case 'afternoon_snack': return 'Afternoon snacks';
    case 'dinner': return 'Dinner';
    case 'late_night': return 'Late-night cravings';
  }
}

export function greetingForPeriod(period: MealPeriod): string {
  switch (period) {
    case 'breakfast': return 'Good morning';
    case 'lunch': return 'Good afternoon';
    case 'afternoon_snack': return 'Good afternoon';
    case 'dinner': return 'Good evening';
    case 'late_night': return 'Late-night cravings';
  }
}

export function resolveTimeContext(now: Date = new Date()): TimeContext {
  const parts = istFormatter.formatToParts(now);
  const rawHour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const rawMinute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number.isInteger(rawMinute) ? rawMinute : 0;
  const mealPeriod = mealPeriodForHour(hour);
  return {
    mealPeriod,
    mealLabel: mealLabelForPeriod(mealPeriod),
    greeting: greetingForPeriod(mealPeriod),
    hour,
    minute,
    timezone: CONTEXT_TIMEZONE,
  };
}
