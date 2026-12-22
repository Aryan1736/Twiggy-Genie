import { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Loader2,
  Terminal,
} from 'lucide-react';
import type { GenieEvent, McpToolName, ToolInputSummary, ToolResultSummary } from '../../types/contracts';

export interface ToolTraceItem {
  key: string;
  name: McpToolName;
  status: 'running' | 'success' | 'rejected' | 'uncertain';
  duration_ms?: number;
  code?: string;
  input?: ToolInputSummary;
  result?: ToolResultSummary;
}

function summarizeToolAction(item: ToolTraceItem): string {
  switch (item.name) {
    case 'search_restaurants':
      return item.result?.matches !== undefined
        ? `Searched open restaurants (${item.result.matches} matched)`
        : 'Searching open restaurants';
    case 'get_menu':
      return item.result?.items !== undefined
        ? `Checked menu & dietary labels (${item.result.items} eligible)`
        : 'Checking menu & dietary labels';
    case 'add_to_cart':
      return 'Added dish to basket';
    case 'edit_cart':
      return 'Updated basket';
    case 'view_cart':
      return 'Read current basket';
    case 'preview_order':
      return 'Generated checkout preview';
    case 'place_order':
      return item.result?.status === 'CONFIRMATION_REQUIRED'
        ? 'Additional confirmation requested'
        : 'Submitted order placement';
    case 'track_order':
      return 'Checked simulated order status';
    case 'cancel_order':
      return 'Requested order cancellation';
  }
}

export function buildToolTraceItems(events: GenieEvent[]): ToolTraceItem[] {
  const byCallId = new Map<string, ToolTraceItem>();
  const ordered: ToolTraceItem[] = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev) continue;

    if (ev.type === 'tool_started') {
      const entry: ToolTraceItem = {
        key: ev.call_id,
        name: ev.name,
        status: 'running',
        input: ev.input,
      };
      byCallId.set(ev.call_id, entry);
      ordered.push(entry);
    } else if (ev.type === 'tool') {
      const existing = ev.call_id ? byCallId.get(ev.call_id) : undefined;
      if (existing) {
        existing.status = ev.outcome;
        existing.duration_ms = ev.duration_ms;
        existing.code = ev.code;
        existing.result = ev.result;
      } else {
        ordered.push({
          key: ev.call_id ?? `tool-${i}`,
          name: ev.name,
          status: ev.outcome,
          duration_ms: ev.duration_ms,
          code: ev.code,
          result: ev.result,
        });
      }
    }
  }

  return ordered;
}

export interface ToolTraceProps {
  items: ToolTraceItem[];
  defaultExpanded?: boolean;
}

export function ToolTrace({ items, defaultExpanded = false }: ToolTraceProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (items.length === 0) return null;

  const totalMs = items.reduce((sum, item) => sum + (item.duration_ms ?? 0), 0);
  const hasRunning = items.some((i) => i.status === 'running');
  const hasRejected = items.some((i) => i.status === 'rejected');
  const hasUncertain = items.some((i) => i.status === 'uncertain');
  const summaryMeta = `${items.length} ${items.length === 1 ? 'step' : 'steps'}${
    totalMs > 0 ? ` · ${totalMs}ms` : ''
  }`;

  return (
    <div className="tool-trace" role="region" aria-label="Genie MCP tool activity">
      <button
        type="button"
        className={`tool-trace-header ${expanded ? 'tool-trace-header--expanded' : ''}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="tool-trace-title">
          <Terminal size={14} strokeWidth={2.4} aria-hidden="true" />
          <span>Genie&apos;s Activity</span>
          {hasRunning && <Loader2 size={13} className="spin-slow" aria-label="Running" />}
          {!hasRunning && !hasRejected && !hasUncertain && (
            <CheckCircle2
              size={14}
              strokeWidth={2.4}
              aria-label="All completed"
              style={{ color: 'var(--color-success-ink)' }}
            />
          )}
          {!hasRunning && hasRejected && (
            <AlertCircle
              size={14}
              strokeWidth={2.4}
              aria-label="Has rejected step"
              style={{ color: 'var(--color-danger)' }}
            />
          )}
          {!hasRunning && !hasRejected && hasUncertain && (
            <HelpCircle size={14} strokeWidth={2.4} aria-label="Has uncertain step" />
          )}
        </span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <span className="tool-trace-meta tabular-nums">{summaryMeta}</span>
          {expanded ? (
            <ChevronUp size={15} strokeWidth={2.4} aria-hidden="true" />
          ) : (
            <ChevronDown size={15} strokeWidth={2.4} aria-hidden="true" />
          )}
        </span>
      </button>

      {expanded && (
        <ul className="tool-trace-list">
          {items.map((item) => (
            <li className="tool-trace-row" key={item.key}>
              <div className="tool-trace-row-main">
                {item.status === 'running' && (
                  <Loader2
                    size={16}
                    strokeWidth={2.4}
                    className="spin-slow"
                    aria-label="Running"
                    style={{ color: 'var(--color-orange)', flexShrink: 0, marginTop: '2px' }}
                  />
                )}
                {item.status === 'success' && (
                  <CheckCircle2
                    size={16}
                    strokeWidth={2.4}
                    aria-label="Completed"
                    style={{ color: 'var(--color-success-ink)', flexShrink: 0, marginTop: '2px' }}
                  />
                )}
                {item.status === 'rejected' && (
                  <AlertCircle
                    size={16}
                    strokeWidth={2.4}
                    aria-label="Rejected"
                    style={{ color: 'var(--color-danger)', flexShrink: 0, marginTop: '2px' }}
                  />
                )}
                {item.status === 'uncertain' && (
                  <HelpCircle
                    size={16}
                    strokeWidth={2.4}
                    aria-label="Uncertain"
                    style={{ color: 'var(--color-ink)', flexShrink: 0, marginTop: '2px' }}
                  />
                )}

                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="tool-trace-desc">
                    {summarizeToolAction(item)}{' '}
                    <span className="tool-trace-name">{item.name}</span>
                    {item.code && (
                      <span
                        className="mono"
                        style={{ fontSize: '12px', color: 'var(--color-danger)', marginLeft: '6px' }}
                      >
                        {item.code}
                      </span>
                    )}
                  </div>

                  {(item.input || item.result) && (
                    <pre className="tool-trace-details">
                      {JSON.stringify(
                        {
                          ...(item.input ? { input: item.input } : {}),
                          ...(item.result ? { result: item.result } : {}),
                        },
                        null,
                        2
                      )}
                    </pre>
                  )}
                </div>
              </div>

              <span className="tool-trace-duration tabular-nums">
                {item.duration_ms !== undefined ? `${item.duration_ms}ms` : '…'}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
