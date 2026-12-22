import { useRef, type FormEvent, type KeyboardEvent } from 'react';
import { SendHorizontal, Sparkles } from 'lucide-react';

const MAX_LENGTH = 2000;

export interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  placeholder?: string;
}

export function ChatComposer({
  value,
  onChange,
  onSubmit,
  disabled = false,
  placeholder = 'Ask Genie anything…',
}: ChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && value.trim().length > 0) {
      onSubmit();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!disabled && value.trim().length > 0) {
        onSubmit();
      }
    }
  };

  return (
    <form className="composer-form" onSubmit={handleSubmit}>
      <div className="composer-box">
        <Sparkles
          size={18}
          strokeWidth={2.2}
          aria-hidden="true"
          style={{ color: 'var(--color-orange)', flexShrink: 0, marginBottom: '12px' }}
        />
        <label htmlFor="genie-composer" className="sr-only">
          Message Genie
        </label>
        <textarea
          ref={textareaRef}
          id="genie-composer"
          className="composer-input"
          rows={1}
          maxLength={MAX_LENGTH}
          value={value}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        <button
          type="submit"
          className="composer-send-btn"
          disabled={disabled || value.trim().length === 0}
          aria-label="Send message"
        >
          <SendHorizontal size={20} strokeWidth={2.3} aria-hidden="true" />
        </button>
      </div>

      <div className="composer-meta-row">
        <span className="composer-hint-desktop">Enter to send · Shift+Enter for new line</span>
        <span className="mono tabular-nums composer-counter">
          {value.length}/{MAX_LENGTH}
        </span>
      </div>
    </form>
  );
}
