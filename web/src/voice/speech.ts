import type { ChatTurnDto, OrderDto, OrderStatus, PreviewDisplayDto } from '../types/contracts.ts';

export type SpeechLocale = 'en-IN' | 'hi-IN';

export interface SpeechLocaleOption {
  code: SpeechLocale;
  shortLabel: string;
  label: string;
}

export const SPEECH_LOCALES: readonly SpeechLocaleOption[] = [
  { code: 'en-IN', shortLabel: 'EN', label: 'English (India)' },
  { code: 'hi-IN', shortLabel: 'HI', label: 'Hindi (India)' },
] as const;

export const DEFAULT_SPEECH_LOCALE: SpeechLocale = 'en-IN';
export const DEFAULT_MAX_RECOGNITION_MS = 30_000;
export const DEFAULT_PROCESSING_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_COMPOSER_LENGTH = 2000;

export type RecognitionStatus =
  | 'idle'
  | 'starting'
  | 'listening'
  | 'processing'
  | 'error'
  | 'unsupported';

export type SynthesisStatus = 'idle' | 'speaking' | 'error' | 'unsupported';

/* Minimal browser Speech API typings so TypeScript works consistently across lib versions. */

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionResultListLike {
  length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number;
  results: SpeechRecognitionResultListLike;
}

export interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionConstructorLike = new () => SpeechRecognitionLike;

export interface SpeechSynthesisVoiceLike {
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
  voiceURI?: string;
}

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: SpeechSynthesisVoiceLike | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

export type SpeechSynthesisUtteranceConstructorLike = new (text: string) => SpeechSynthesisUtteranceLike;

export interface SpeechSynthesisLike {
  speaking?: boolean;
  pending?: boolean;
  getVoices(): SpeechSynthesisVoiceLike[];
  speak(utterance: SpeechSynthesisUtteranceLike): void;
  cancel(): void;
  addEventListener?(type: 'voiceschanged', listener: () => void): void;
  removeEventListener?(type: 'voiceschanged', listener: () => void): void;
  onvoiceschanged?: (() => void) | null;
}

export interface VoiceEnvironment {
  SpeechRecognition?: SpeechRecognitionConstructorLike;
  webkitSpeechRecognition?: SpeechRecognitionConstructorLike;
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: SpeechSynthesisUtteranceConstructorLike;
}

export function getDefaultVoiceEnvironment(): VoiceEnvironment {
  if (typeof window === 'undefined') return {};
  const win = window as unknown as Record<string, unknown>;
  return {
    SpeechRecognition:
      typeof win.SpeechRecognition === 'function'
        ? (win.SpeechRecognition as SpeechRecognitionConstructorLike)
        : undefined,
    webkitSpeechRecognition:
      typeof win.webkitSpeechRecognition === 'function'
        ? (win.webkitSpeechRecognition as SpeechRecognitionConstructorLike)
        : undefined,
    speechSynthesis:
      win.speechSynthesis && typeof win.speechSynthesis === 'object'
        ? (win.speechSynthesis as SpeechSynthesisLike)
        : undefined,
    SpeechSynthesisUtterance:
      typeof win.SpeechSynthesisUtterance === 'function'
        ? (win.SpeechSynthesisUtterance as SpeechSynthesisUtteranceConstructorLike)
        : undefined,
  };
}

export interface RecognitionSupport {
  supported: boolean;
  ctor: SpeechRecognitionConstructorLike | null;
  isPrefixed: boolean;
}

export function detectSpeechRecognition(env: VoiceEnvironment = getDefaultVoiceEnvironment()): RecognitionSupport {
  if (typeof env.SpeechRecognition === 'function') {
    return { supported: true, ctor: env.SpeechRecognition, isPrefixed: false };
  }
  if (typeof env.webkitSpeechRecognition === 'function') {
    return { supported: true, ctor: env.webkitSpeechRecognition, isPrefixed: true };
  }
  return { supported: false, ctor: null, isPrefixed: false };
}

export interface SynthesisSupport {
  supported: boolean;
  synthesis: SpeechSynthesisLike | null;
  Utterance: SpeechSynthesisUtteranceConstructorLike | null;
}

export function detectSpeechSynthesis(env: VoiceEnvironment = getDefaultVoiceEnvironment()): SynthesisSupport {
  if (
    env.speechSynthesis &&
    typeof env.speechSynthesis.speak === 'function' &&
    typeof env.speechSynthesis.cancel === 'function' &&
    typeof env.speechSynthesis.getVoices === 'function' &&
    typeof env.SpeechSynthesisUtterance === 'function'
  ) {
    return {
      supported: true,
      synthesis: env.speechSynthesis,
      Utterance: env.SpeechSynthesisUtterance,
    };
  }
  return { supported: false, synthesis: null, Utterance: null };
}

export interface SpeechErrorInfo {
  code: string;
  message: string;
  recoverable: boolean;
}

export function mapRecognitionError(errorCode: string): SpeechErrorInfo {
  switch (errorCode) {
    case 'not-allowed':
      return {
        code: 'not-allowed',
        message: 'Microphone permission was denied or dismissed. Allow mic access in your browser, or type your message.',
        recoverable: true,
      };
    case 'service-not-allowed':
      return {
        code: 'service-not-allowed',
        message: 'Speech recognition is blocked or unavailable in this browser. You can keep typing instead.',
        recoverable: false,
      };
    case 'audio-capture':
      return {
        code: 'audio-capture',
        message: 'No microphone was found or it could not be used. Check your device or type your message.',
        recoverable: true,
      };
    case 'no-speech':
      return {
        code: 'no-speech',
        message: 'No speech was detected. Try speaking again or type your message.',
        recoverable: true,
      };
    case 'network':
      return {
        code: 'network',
        message: 'Speech recognition could not reach your browser’s speech network service (some browsers such as Brave or offline networks block it). Keep typing your message instead — typed chat works in English, Hindi, and Hinglish.',
        recoverable: true,
      };
    case 'language-not-supported':
      return {
        code: 'language-not-supported',
        message: 'The selected speech language is not supported by this browser. Try switching language or typing.',
        recoverable: true,
      };
    case 'aborted':
      return {
        code: 'aborted',
        message: 'Voice input stopped before finishing. You can edit the text or try again.',
        recoverable: true,
      };
    default:
      return {
        code: errorCode || 'unknown',
        message: 'Voice input could not complete. Your typed text is preserved.',
        recoverable: true,
      };
  }
}

export interface MergedTranscriptResult {
  value: string;
  added: string;
  truncated: boolean;
}

/**
 * Combines existing composer text with finalized and interim speech transcripts
 * without overwriting typed text, altering safety-critical wording, or exceeding maxLength.
 */
export function mergeTranscriptIntoComposer(
  baseText: string,
  finalized: string,
  interim: string,
  maxLength = DEFAULT_MAX_COMPOSER_LENGTH
): MergedTranscriptResult {
  const safeBase = baseText;
  const parts: string[] = [];
  if (finalized.trim().length > 0) parts.push(finalized.trim());
  if (interim.trim().length > 0) parts.push(interim.trim());
  const added = parts.join(' ');

  if (!added) {
    if (safeBase.length > maxLength) {
      return { value: safeBase.slice(0, maxLength), added: '', truncated: true };
    }
    return { value: safeBase, added: '', truncated: false };
  }

  const needsSpace = safeBase.length > 0 && !/\s$/.test(safeBase);
  const combined = `${safeBase}${needsSpace ? ' ' : ''}${added}`;
  if (combined.length > maxLength) {
    return { value: combined.slice(0, maxLength), added, truncated: true };
  }
  return { value: combined, added, truncated: false };
}

function normalizeLangTag(tag: string): string {
  return tag.trim().toLowerCase().replace(/_/g, '-');
}

const DEVANAGARI_SCRIPT_RE = /\p{Script=Devanagari}/u;

/**
 * Picks the synthesis locale for reading a message aloud. Devanagari text always uses
 * 'hi-IN' even when the composer mic toggle is set to 'en-IN'. Latin English and Roman
 * Hinglish respect the user's selected locale.
 */
export function resolveSpeechOutputLocale(text: string, fallbackLocale: SpeechLocale): SpeechLocale {
  return DEVANAGARI_SCRIPT_RE.test(text) ? 'hi-IN' : fallbackLocale;
}

/**
 * Selects the best available synthesis voice for the requested Indian English or Hindi locale,
 * gracefully falling back to supported voices when an exact match is unavailable.
 */
export function selectBestVoice(
  voices: readonly SpeechSynthesisVoiceLike[],
  locale: SpeechLocale
): SpeechSynthesisVoiceLike | null {
  if (voices.length === 0) return null;
  const target = normalizeLangTag(locale);
  const languagePrefix = target.split('-')[0] ?? target;

  const exact = voices.find((v) => normalizeLangTag(v.lang) === target);
  if (exact) return exact;

  const sameLang = voices.find((v) => normalizeLangTag(v.lang).startsWith(`${languagePrefix}-`));
  if (sameLang) return sameLang;

  if (locale === 'hi-IN') {
    const indianEnglish = voices.find((v) => normalizeLangTag(v.lang) === 'en-in');
    if (indianEnglish) return indianEnglish;
  } else {
    const anyEnglish = voices.find((v) => normalizeLangTag(v.lang).startsWith('en-'));
    if (anyEnglish) return anyEnglish;
  }

  const defaultVoice = voices.find((v) => Boolean(v.default));
  if (defaultVoice) return defaultVoice;

  return voices[0] ?? null;
}

function orderStatusLabel(status: OrderStatus): string {
  switch (status) {
    case 'PLACED':
      return 'placed';
    case 'ACCEPTED':
      return 'accepted by the restaurant';
    case 'PREPARING':
      return 'being prepared';
    case 'OUT_FOR_DELIVERY':
      return 'out for delivery';
    case 'DELIVERED':
      return 'delivered';
    case 'CANCELLED':
      return 'cancelled';
  }
}

function summarizePreviewForSpeech(preview: PreviewDisplayDto, isStage2: boolean): string {
  const itemCount = preview.cart.items.reduce((sum, item) => sum + item.quantity, 0);
  const itemWord = itemCount === 1 ? 'item' : 'items';
  const heading = isStage2
    ? 'Second confirmation required for this high-value order.'
    : 'Order preview ready for your review.';
  const totalPart = `Total is ${preview.cart.total} rupees for ${itemCount} ${itemWord}.`;
  const note =
    isStage2 || preview.confirmations_required === 2
      ? 'Use the review controls or explicitly submit your confirmation.'
      : 'Please review the total and delivery address before confirming.';
  return `${heading} ${totalPart} ${note}`;
}

function summarizeOrderForSpeech(order: OrderDto): string {
  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  const itemWord = itemCount === 1 ? 'item' : 'items';
  return `Order from ${order.restaurant_name} is ${orderStatusLabel(order.status)}. Total ${order.total} rupees for ${itemCount} ${itemWord}. This is a simulated order.`;
}

/**
 * Produces safe, human-readable text for speech synthesis from a settled Genie turn.
 * Never includes raw tool traces, JSON, confirmation IDs, prompt IDs, tokens, or internal errors.
 */
export function buildTurnSpeechText(
  turn: ChatTurnDto,
  knownOrdersById: Readonly<Record<string, OrderDto>> = {}
): string | null {
  if (turn.status !== 'settled') return null;

  const segments: string[] = [];
  for (const frame of turn.events) {
    const ev = frame.event;
    if (ev.type === 'assistant') {
      const cleaned = ev.text.trim();
      if (cleaned) segments.push(cleaned);
    } else if (ev.type === 'clarification') {
      const cleaned = ev.text.trim();
      if (cleaned) segments.push(cleaned);
    } else if (ev.type === 'preview') {
      segments.push(summarizePreviewForSpeech(ev.preview, ev.preview.approval_step === 2));
    } else if (ev.type === 'high_value_approval') {
      segments.push(summarizePreviewForSpeech(ev.preview, true));
    } else if (ev.type === 'order') {
      const authoritative = knownOrdersById[ev.order.id] ?? ev.order;
      segments.push(summarizeOrderForSpeech(authoritative));
    }
  }

  if (segments.length === 0) return null;
  return segments.join(' ');
}

export interface SpeechRecognitionSnapshot {
  supported: boolean;
  status: RecognitionStatus;
  locale: SpeechLocale;
  finalTranscript: string;
  interimTranscript: string;
  mergedText: string;
  truncated: boolean;
  error: SpeechErrorInfo | null;
}

export interface StartRecognitionOptions {
  locale: SpeechLocale;
  baseText: string;
  maxLength?: number;
  maxDurationMs?: number;
}

export interface SpeechRecognitionControllerOptions {
  env?: VoiceEnvironment;
  locale?: SpeechLocale;
  onStateChange?: (snapshot: SpeechRecognitionSnapshot) => void;
  onTranscriptUpdate?: (value: string, truncated: boolean) => void;
  onWillStart?: () => void;
}

export class SpeechRecognitionController {
  private readonly support: RecognitionSupport;
  private readonly onStateChange?: (snapshot: SpeechRecognitionSnapshot) => void;
  private readonly onTranscriptUpdate?: (value: string, truncated: boolean) => void;
  private readonly onWillStart?: () => void;

  private activeRecognition: SpeechRecognitionLike | null = null;
  private sessionId = 0;
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private processingTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private baseText = '';
  private maxLength = DEFAULT_MAX_COMPOSER_LENGTH;
  private stopRequested = false;
  private destroyed = false;

  private state: SpeechRecognitionSnapshot;

  constructor(options: SpeechRecognitionControllerOptions = {}) {
    this.support = detectSpeechRecognition(options.env);
    this.onStateChange = options.onStateChange;
    this.onTranscriptUpdate = options.onTranscriptUpdate;
    this.onWillStart = options.onWillStart;
    this.state = {
      supported: this.support.supported,
      status: this.support.supported ? 'idle' : 'unsupported',
      locale: options.locale ?? DEFAULT_SPEECH_LOCALE,
      finalTranscript: '',
      interimTranscript: '',
      mergedText: '',
      truncated: false,
      error: null,
    };
  }

  getSnapshot(): SpeechRecognitionSnapshot {
    return { ...this.state };
  }

  setLocale(locale: SpeechLocale): void {
    if (locale === this.state.locale) return;
    // Never leave a recognition session running under a stale locale.
    if (
      this.activeRecognition ||
      this.state.status === 'starting' ||
      this.state.status === 'listening' ||
      this.state.status === 'processing'
    ) {
      this.abort();
    }
    this.state = { ...this.state, locale };
    this.emitState();
  }

  clearError(): void {
    if (!this.state.error && this.state.status !== 'error') return;
    this.state = {
      ...this.state,
      status: this.support.supported ? 'idle' : 'unsupported',
      error: null,
    };
    this.emitState();
  }

  start(options: StartRecognitionOptions): boolean {
    if (this.destroyed) return false;
    if (!this.support.supported || !this.support.ctor) {
      this.state = {
        ...this.state,
        status: 'unsupported',
        error: {
          code: 'unsupported',
          message: 'Voice input is not supported in this browser. Use the text box to message Genie.',
          recoverable: false,
        },
      };
      this.emitState();
      return false;
    }

    // Prevent multiple concurrent recognition sessions.
    if (
      this.activeRecognition ||
      this.state.status === 'starting' ||
      this.state.status === 'listening' ||
      this.state.status === 'processing'
    ) {
      return false;
    }

    this.onWillStart?.();

    const currentSession = ++this.sessionId;
    this.baseText = options.baseText;
    this.maxLength = options.maxLength ?? DEFAULT_MAX_COMPOSER_LENGTH;
    this.stopRequested = false;

    let recognition: SpeechRecognitionLike;
    try {
      recognition = new this.support.ctor();
    } catch {
      this.state = {
        ...this.state,
        status: 'error',
        locale: options.locale,
        error: mapRecognitionError('service-not-allowed'),
      };
      this.emitState();
      return false;
    }

    recognition.lang = options.locale;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    this.activeRecognition = recognition;
    this.state = {
      ...this.state,
      status: 'starting',
      locale: options.locale,
      finalTranscript: '',
      interimTranscript: '',
      mergedText: this.baseText,
      truncated: false,
      error: null,
    };
    this.emitState();

    const maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_RECOGNITION_MS;
    this.timeoutId = setTimeout(() => {
      if (this.sessionId !== currentSession || this.activeRecognition !== recognition) return;
      if (this.state.status === 'starting') {
        // Stalled permission prompt or startup: abort cleanly because stop() may never emit onend.
        this.abort();
        this.state = {
          ...this.state,
          status: 'error',
          error: {
            code: 'start-timeout',
            message: 'Voice input timed out before starting. Check microphone permission or type your message.',
            recoverable: true,
          },
        };
        this.emitState();
        return;
      }
      this.stop();
    }, maxDurationMs);

    recognition.onstart = () => {
      if (this.destroyed || this.sessionId !== currentSession) return;
      this.state = {
        ...this.state,
        status: 'listening',
        error: null,
      };
      this.emitState();
    };

    recognition.onresult = (event) => {
      if (this.destroyed || this.sessionId !== currentSession) return;
      const finalChunks: string[] = [];
      const interimChunks: string[] = [];
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        const alt = result?.[0];
        if (!result || !alt?.transcript) continue;
        if (result.isFinal) {
          finalChunks.push(alt.transcript.trim());
        } else {
          interimChunks.push(alt.transcript.trim());
        }
      }
      const finalized = finalChunks.filter(Boolean).join(' ');
      const interim = interimChunks.filter(Boolean).join(' ');
      const merged = mergeTranscriptIntoComposer(this.baseText, finalized, interim, this.maxLength);

      this.state = {
        ...this.state,
        finalTranscript: finalized,
        interimTranscript: interim,
        mergedText: merged.value,
        truncated: merged.truncated,
      };
      this.emitState();
      this.onTranscriptUpdate?.(merged.value, merged.truncated);
    };

    recognition.onerror = (event) => {
      if (this.destroyed || this.sessionId !== currentSession) return;
      const mapped = mapRecognitionError(event.error);
      this.clearSessionTimer();
      this.state = {
        ...this.state,
        status: 'error',
        error: mapped,
      };
      this.emitState();
    };

    recognition.onend = () => {
      if (this.sessionId !== currentSession) return;
      this.clearSessionTimer();
      this.activeRecognition = null;

      if (this.destroyed) return;

      // Preserve any finalized transcript and clear lingering interim text cleanly.
      const settled = mergeTranscriptIntoComposer(
        this.baseText,
        this.state.finalTranscript,
        '',
        this.maxLength
      );
      if (this.state.interimTranscript.length > 0) {
        this.onTranscriptUpdate?.(settled.value, settled.truncated);
      }

      const keepError = this.state.status === 'error' && this.state.error !== null;
      this.state = {
        ...this.state,
        status: keepError ? 'error' : this.support.supported ? 'idle' : 'unsupported',
        interimTranscript: '',
        mergedText: settled.value,
        truncated: settled.truncated,
      };
      this.stopRequested = false;
      this.emitState();
    };

    try {
      recognition.start();
      return true;
    } catch {
      this.clearSessionTimer();
      this.activeRecognition = null;
      this.state = {
        ...this.state,
        status: 'error',
        error: mapRecognitionError('service-not-allowed'),
      };
      this.emitState();
      return false;
    }
  }

  stop(): void {
    if (!this.activeRecognition || this.stopRequested) return;
    this.stopRequested = true;
    this.clearSessionTimer();
    const recognition = this.activeRecognition;
    const stopSessionId = this.sessionId;
    this.state = {
      ...this.state,
      status: 'processing',
    };
    this.emitState();
    this.processingTimeoutId = setTimeout(() => {
      if (this.destroyed || this.sessionId !== stopSessionId || this.activeRecognition !== recognition) return;
      this.abort();
    }, DEFAULT_PROCESSING_TIMEOUT_MS);
    try {
      recognition.stop();
    } catch {
      // Recognition may have already ended; finalize cleanly.
      this.clearSessionTimer();
      this.activeRecognition = null;
      this.stopRequested = false;
      this.state = {
        ...this.state,
        status: this.support.supported ? 'idle' : 'unsupported',
      };
      this.emitState();
    }
  }

  abort(): void {
    this.clearSessionTimer();
    this.sessionId++;
    const recognition = this.activeRecognition;
    this.activeRecognition = null;
    this.stopRequested = false;
    if (recognition) {
      recognition.onstart = null;
      recognition.onresult = null;
      recognition.onerror = null;
      recognition.onend = null;
      try {
        recognition.abort();
      } catch {
        // Ignore teardown errors from browser recognition instances.
      }
    }
    if (!this.destroyed && this.state.status !== 'idle' && this.state.status !== 'unsupported') {
      this.state = {
        ...this.state,
        status: this.support.supported ? 'idle' : 'unsupported',
        interimTranscript: '',
      };
      this.emitState();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.abort();
  }

  private clearSessionTimer(): void {
    if (this.timeoutId !== null) {
      clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    if (this.processingTimeoutId !== null) {
      clearTimeout(this.processingTimeoutId);
      this.processingTimeoutId = null;
    }
  }

  private emitState(): void {
    this.onStateChange?.(this.getSnapshot());
  }
}

export interface SpeechSynthesisSnapshot {
  supported: boolean;
  status: SynthesisStatus;
  activeKey: string | null;
  autoRead: boolean;
  voiceName: string | null;
  error: string | null;
}

export interface SpeechSynthesisControllerOptions {
  env?: VoiceEnvironment;
  autoRead?: boolean;
  onStateChange?: (snapshot: SpeechSynthesisSnapshot) => void;
  onWillSpeak?: () => void;
}

export class SpeechSynthesisController {
  private readonly support: SynthesisSupport;
  private readonly onStateChange?: (snapshot: SpeechSynthesisSnapshot) => void;
  private readonly onWillSpeak?: () => void;

  private voices: SpeechSynthesisVoiceLike[] = [];
  private playbackId = 0;
  private spokenKeys = new Set<string>();
  private destroyed = false;
  private readonly voicesChangedHandler: () => void;

  private state: SpeechSynthesisSnapshot;

  constructor(options: SpeechSynthesisControllerOptions = {}) {
    this.support = detectSpeechSynthesis(options.env);
    this.onStateChange = options.onStateChange;
    this.onWillSpeak = options.onWillSpeak;
    this.state = {
      supported: this.support.supported,
      status: this.support.supported ? 'idle' : 'unsupported',
      activeKey: null,
      autoRead: options.autoRead ?? false,
      voiceName: null,
      error: null,
    };

    this.voicesChangedHandler = () => {
      if (this.destroyed || !this.support.synthesis) return;
      this.refreshVoices();
    };

    if (this.support.synthesis) {
      this.refreshVoices();
      if (typeof this.support.synthesis.addEventListener === 'function') {
        this.support.synthesis.addEventListener('voiceschanged', this.voicesChangedHandler);
      } else {
        this.support.synthesis.onvoiceschanged = this.voicesChangedHandler;
      }
    }
  }

  getSnapshot(): SpeechSynthesisSnapshot {
    return { ...this.state };
  }

  setAutoRead(enabled: boolean): void {
    this.state = { ...this.state, autoRead: enabled };
    this.emitState();
  }

  clearError(): void {
    if (!this.state.error && this.state.status !== 'error') return;
    this.state = {
      ...this.state,
      status: this.support.supported ? 'idle' : 'unsupported',
      error: null,
    };
    this.emitState();
  }

  resetSpokenHistory(): void {
    this.spokenKeys.clear();
  }

  markAlreadySeen(key: string): void {
    this.spokenKeys.add(key);
  }

  /**
   * Reads a settled response aloud only once when autoRead is enabled.
   */
  speakIfNew(key: string, text: string, locale: SpeechLocale): boolean {
    if (!this.state.autoRead) return false;
    if (this.spokenKeys.has(key)) return false;
    return this.speak(key, text, locale);
  }

  speak(key: string, text: string, locale: SpeechLocale): boolean {
    if (this.destroyed) return false;
    const cleaned = text.trim();
    if (!cleaned) return false;

    if (!this.support.supported || !this.support.synthesis || !this.support.Utterance) {
      this.state = {
        ...this.state,
        status: 'unsupported',
        activeKey: null,
        error: 'Read-aloud is not supported in this browser.',
      };
      this.emitState();
      return false;
    }

    // Prevent duplicate overlapping playback of the same message.
    if (this.state.activeKey === key && this.state.status === 'speaking') {
      return false;
    }

    this.onWillSpeak?.();

    // Advance playbackId BEFORE cancel() so synchronous 'canceled'/'interrupted' events are ignored.
    const currentPlayback = ++this.playbackId;
    this.cancelInternal();

    this.refreshVoices();
    const voice = selectBestVoice(this.voices, locale);

    let utterance: SpeechSynthesisUtteranceLike;
    try {
      utterance = new this.support.Utterance(cleaned);
    } catch {
      this.state = {
        ...this.state,
        status: 'error',
        activeKey: null,
        error: 'Could not start speech playback.',
      };
      this.emitState();
      return false;
    }

    utterance.lang = voice?.lang ?? locale;
    utterance.rate = 1;
    utterance.pitch = 1;
    utterance.volume = 1;
    if (voice) {
      utterance.voice = voice;
    }

    this.spokenKeys.add(key);
    this.state = {
      ...this.state,
      status: 'idle',
      activeKey: key,
      voiceName: voice?.name ?? null,
      error: null,
    };

    utterance.onstart = () => {
      if (this.destroyed || this.playbackId !== currentPlayback) return;
      this.state = {
        ...this.state,
        status: 'speaking',
        activeKey: key,
        error: null,
      };
      this.emitState();
    };

    utterance.onend = () => {
      if (this.destroyed || this.playbackId !== currentPlayback) return;
      this.state = {
        ...this.state,
        status: 'idle',
        activeKey: null,
      };
      this.emitState();
    };

    utterance.onerror = (event) => {
      if (this.destroyed || this.playbackId !== currentPlayback) return;
      // Browser cancel() often emits 'canceled' or 'interrupted'; treat those quietly.
      if (event.error === 'canceled' || event.error === 'interrupted') {
        this.state = {
          ...this.state,
          status: 'idle',
          activeKey: null,
        };
        this.emitState();
        return;
      }
      this.state = {
        ...this.state,
        status: 'error',
        activeKey: null,
        error: 'Could not play speech output on this device.',
      };
      this.emitState();
    };

    try {
      this.support.synthesis.speak(utterance);
      this.emitState();
      return true;
    } catch {
      this.state = {
        ...this.state,
        status: 'error',
        activeKey: null,
        error: 'Could not play speech output on this device.',
      };
      this.emitState();
      return false;
    }
  }

  stop(): void {
    this.playbackId++;
    this.cancelInternal();
    if (!this.destroyed && this.state.status !== 'unsupported') {
      if (this.state.status !== 'idle' || this.state.activeKey !== null) {
        this.state = {
          ...this.state,
          status: 'idle',
          activeKey: null,
        };
        this.emitState();
      }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.playbackId++;
    this.cancelInternal();
    if (this.support.synthesis) {
      if (typeof this.support.synthesis.removeEventListener === 'function') {
        this.support.synthesis.removeEventListener('voiceschanged', this.voicesChangedHandler);
      } else if (this.support.synthesis.onvoiceschanged === this.voicesChangedHandler) {
        this.support.synthesis.onvoiceschanged = null;
      }
    }
  }

  private refreshVoices(): void {
    if (!this.support.synthesis) return;
    try {
      this.voices = this.support.synthesis.getVoices() ?? [];
    } catch {
      this.voices = [];
    }
  }

  private cancelInternal(): void {
    if (!this.support.synthesis) return;
    try {
      this.support.synthesis.cancel();
    } catch {
      // Ignore browser speech cancel exceptions.
    }
  }

  private emitState(): void {
    this.onStateChange?.(this.getSnapshot());
  }
}

export interface VoiceCoordinator {
  recognition: SpeechRecognitionController;
  synthesis: SpeechSynthesisController;
  stopAll(): void;
  destroy(): void;
}

/**
 * Wires recognition and synthesis together with strict mutual exclusion so
 * playback can never run while the microphone is listening and vice versa.
 */
export function createVoiceCoordinator(options: {
  env?: VoiceEnvironment;
  locale?: SpeechLocale;
  autoRead?: boolean;
  onRecognitionState?: (snapshot: SpeechRecognitionSnapshot) => void;
  onSynthesisState?: (snapshot: SpeechSynthesisSnapshot) => void;
  onTranscriptUpdate?: (value: string, truncated: boolean) => void;
} = {}): VoiceCoordinator {
  let recognition!: SpeechRecognitionController;
  let synthesis!: SpeechSynthesisController;

  synthesis = new SpeechSynthesisController({
    env: options.env,
    autoRead: options.autoRead ?? false,
    onStateChange: options.onSynthesisState,
    onWillSpeak: () => {
      recognition.abort();
    },
  });

  recognition = new SpeechRecognitionController({
    env: options.env,
    locale: options.locale ?? DEFAULT_SPEECH_LOCALE,
    onStateChange: options.onRecognitionState,
    onTranscriptUpdate: options.onTranscriptUpdate,
    onWillStart: () => {
      synthesis.stop();
    },
  });

  return {
    recognition,
    synthesis,
    stopAll() {
      recognition.abort();
      synthesis.stop();
    },
    destroy() {
      recognition.destroy();
      synthesis.destroy();
    },
  };
}
