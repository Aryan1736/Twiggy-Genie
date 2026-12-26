import { toolInputSummary, toolResultSummary } from '../../shared/genie.ts';
import type { McpInput, McpOutput, McpToolName } from '../../shared/mcp.ts';
import { redact } from './redaction.ts';

const safeTextKeys = new Set(['cuisine', 'restaurant_name', 'dish_name', 'query']);

export function traceInput(args: McpInput<McpToolName>) {
  // Credentials and private cart metadata never enter a trace; filter strings are redacted and bounded.
  const keys = Object.keys(toolInputSummary.shape);
  return toolInputSummary.safeParse(Object.fromEntries(Object.entries(args).filter(([key, value]) =>
    keys.includes(key) && value !== undefined && (!Array.isArray(value) || value.length > 0)).map(([key, value]) =>
    [key, safeTextKeys.has(key) && typeof value === 'string' ? redact(value).slice(0, 100) : value]))).data ?? {};
}

export function traceResult(data: McpOutput<McpToolName>) {
  if ('restaurants' in data) return toolResultSummary.parse({ matches: data.total });
  if ('dishes' in data) return toolResultSummary.parse({ matches: data.dishes.length });
  if ('cart' in data) return toolResultSummary.parse({
    items: data.cart.items.length, total: data.cart.total,
    ...(data.cart.eta_minutes !== undefined ? { eta_minutes: data.cart.eta_minutes } : {}),
    approvals_required: data.confirmations_required
  });
  if ('status' in data && data.status === 'CONFIRMATION_REQUIRED') {
    return toolResultSummary.parse({ status: data.status, total: data.total, approvals_required: data.confirmations_required });
  }
  return toolResultSummary.parse({
    items: data.items.length, total: data.total, ...(data.eta_minutes !== undefined ? { eta_minutes: data.eta_minutes } : {}),
    ...('status' in data ? { status: data.status } : {})
  });
}
