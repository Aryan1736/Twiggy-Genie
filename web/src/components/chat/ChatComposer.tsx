import { useRef, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  Loader2,
  Mic,
  MicOff,
  SendHorizontal,
  Sparkles,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  SPEECH_LOCALES,
  type SpeechLocale,
  type SpeechRecognitionSnapshot,
} from '../../voice/speech';

const MAX_LENGTH = 2000;

export interface ChatComposerVoiceProps {
  locale: SpeechLocale;
  onLocaleChange: (locale: SpeechLocale) => void;
  recognition: SpeechRecognitionSnapshot;
  onStartListening: () => void;
  onStopListening: () => void;
  onAbortListening: () => void;
  onClearRecognitionError: () => void;
  synthesisSupported: boolean;
  autoRead: boolean;
  onAutoReadChange: (enabled: boolean) => void;
}

export interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  disabled?: boolean;
  placeholder?: string;
  voice?: ChatComposerVoiceProps;
}

export function ChatComposer({
  value,
  onChange,
  onSubmit,
  disabled = false,
  placeholder = 'Ask Genie anything…',
  voice,
}: ChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const recStatus = voice?.recognition.status ?? 'unsupported';
  const isListening = recStatus === 'listening';
  const isStarting = recStatus === 'starting';
  const isProcessing = recStatus === 'processing';
  const isMicActive = isListening || isStarting || isProcessing;
  const micSupported = Boolean(voice?.recognition.supported);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!disabled && value.trim().length > 0) {
      if (isMicActive) voice?.onAbortListening();
      onSubmit();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!disabled && value.trim().length > 0) {
        if (isMicActive) voice?.onAbortListening();
        onSubmit();
      }
    }
  };

  const handleMicClick = () => {
    if (!voice || !micSupported) return;
    if (isMicActive) {
      voice.onStopListening();
    } else if (!disabled) {
      voice.onStartListening();
    }
    textareaRef.current?.focus();
  };

  const statusText = (() => {
    if (!voice) return null;
    if (isStarting) return 'Starting microphone…';
    if (isListening) return 'Listening… Speak now, then stop and review before sending.';
    if (isProcessing) return 'Finishing transcript…';
    if (voice.recognition.truncated) {
      return `Transcript reached the ${MAX_LENGTH}-character limit. Edit before sending.`;
    }
    return null;
  })();

  const micLabel = !micSupported
    ? 'Voice input unavailable in this browser'
    : isMicActive
      ? 'Stop voice input'
      : `Start voice input (${voice?.locale === 'hi-IN' ? 'Hindi' : 'English India'})`;

  return (
    <form className="composer-form" onSubmit={handleSubmit}>
      <div className={`composer-box ${isListening ? 'composer-box--listening' : ''}`}>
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
          onChange={(e) => {
            if (isMicActive) {
              voice?.onAbortListening();
            }
            onChange(e.target.value);
          }}
          onKeyDown={handleKeyDown}
        />

        {voice && (
          <button
            type="button"
            className={`composer-mic-btn ${
              isListening
                ? 'composer-mic-btn--listening'
                : isStarting || isProcessing
                  ? 'composer-mic-btn--busy'
                  : ''
            }`}
            disabled={!micSupported || (disabled && !isMicActive)}
            aria-label={micLabel}
            aria-pressed={isMicActive}
            title={micLabel}
            onClick={handleMicClick}
          >
            {!micSupported ? (
              <MicOff size={19} strokeWidth={2.2} aria-hidden="true" />
            ) : isStarting || isProcessing ? (
              <Loader2 size={19} strokeWidth={2.3} className="spin-slow" aria-hidden="true" />
            ) : isListening ? (
              <Square size={16} strokeWidth={2.5} fill="currentColor" aria-hidden="true" />
            ) : (
              <Mic size={19} strokeWidth={2.2} aria-hidden="true" />
            )}
          </button>
        )}

        <button
          type="submit"
          className="composer-send-btn"
          disabled={disabled || value.trim().length === 0}
          aria-label="Send message"
        >
          <SendHorizontal size={20} strokeWidth={2.3} aria-hidden="true" />
        </button>
      </div>

      {voice && statusText && (
        <div
          className={`composer-voice-status ${
            isListening ? 'composer-voice-status--listening' : ''
          }`}
          role="status"
          aria-live="polite"
        >
          <span className="composer-voice-status-dot" aria-hidden="true" />
          <span>{statusText}</span>
          {isMicActive && (
            <button
              type="button"
              className="composer-voice-stop-link"
              onClick={() => {
                voice.onStopListening();
                textareaRef.current?.focus();
              }}
            >
              Stop
            </button>
          )}
        </div>
      )}

      {voice && voice.recognition.error && (
        <div className="composer-voice-error" role="alert">
          <AlertCircle size={14} strokeWidth={2.2} aria-hidden="true" style={{ flexShrink: 0 }} />
          <span>{voice.recognition.error.message}</span>
          <button
            type="button"
            className="composer-voice-dismiss"
            onClick={voice.onClearRecognitionError}
          >
            Dismiss
          </button>
        </div>
      )}

      <div className="composer-meta-row">
        <div className="composer-meta-left">
          {voice && (
            <label className="composer-lang-control" title="Controls voice mic & read-aloud only. Typed chat automatically replies in your language.">
              <span className="sr-only">Voice input and playback language</span>
              <select
                className="composer-lang-select"
                value={voice.locale}
                aria-label="Voice input and playback language"
                disabled={isMicActive}
                onChange={(e) => voice.onLocaleChange(e.target.value as SpeechLocale)}
              >
                {SPEECH_LOCALES.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    Voice: {opt.shortLabel} · {opt.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {voice && voice.synthesisSupported && (
            <button
              type="button"
              className={`composer-autoread-btn ${
                voice.autoRead ? 'composer-autoread-btn--active' : ''
              }`}
              aria-pressed={voice.autoRead}
              aria-label={voice.autoRead ? 'Turn off automatic read-aloud' : 'Turn on automatic read-aloud'}
              title="Automatically read new Genie responses aloud (off by default)"
              onClick={() => voice.onAutoReadChange(!voice.autoRead)}
            >
              {voice.autoRead ? (
                <Volume2 size={13} strokeWidth={2.3} aria-hidden="true" />
              ) : (
                <VolumeX size={13} strokeWidth={2.2} aria-hidden="true" />
              )}
              <span>Auto-read {voice.autoRead ? 'on' : 'off'}</span>
            </button>
          )}

          {voice && !micSupported && (
            <span className="composer-voice-note">Voice input unavailable; typing works normally</span>
          )}

          {voice && micSupported && !statusText && !voice.recognition.error && (
            <span className="composer-voice-note">
              Voice selector affects mic &amp; read-aloud only · Typed chat replies in your language
            </span>
          )}
        </div>

        <div className="composer-meta-right">
          <span className="composer-hint-desktop">Enter to send · Shift+Enter for new line</span>
          <span className="mono tabular-nums composer-counter">
            {value.length}/{MAX_LENGTH}
          </span>
        </div>
      </div>
    </form>
  );
}
