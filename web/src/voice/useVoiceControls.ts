import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createVoiceCoordinator,
  DEFAULT_SPEECH_LOCALE,
  detectSpeechRecognition,
  detectSpeechSynthesis,
  resolveSpeechOutputLocale,
  type SpeechLocale,
  type SpeechRecognitionSnapshot,
  type SpeechSynthesisSnapshot,
  type VoiceCoordinator,
} from './speech';

export interface UseVoiceControlsOptions {
  onTranscriptChange: (value: string) => void;
}

function initialRecognitionSnapshot(): SpeechRecognitionSnapshot {
  const support = detectSpeechRecognition();
  return {
    supported: support.supported,
    status: support.supported ? 'idle' : 'unsupported',
    locale: DEFAULT_SPEECH_LOCALE,
    finalTranscript: '',
    interimTranscript: '',
    mergedText: '',
    truncated: false,
    error: null,
  };
}

function initialSynthesisSnapshot(): SpeechSynthesisSnapshot {
  const support = detectSpeechSynthesis();
  return {
    supported: support.supported,
    status: support.supported ? 'idle' : 'unsupported',
    activeKey: null,
    autoRead: false,
    voiceName: null,
    error: null,
  };
}

export function useVoiceControls({ onTranscriptChange }: UseVoiceControlsOptions) {
  const [locale, setLocaleState] = useState<SpeechLocale>(DEFAULT_SPEECH_LOCALE);
  const [recognition, setRecognition] = useState<SpeechRecognitionSnapshot>(initialRecognitionSnapshot);
  const [synthesis, setSynthesis] = useState<SpeechSynthesisSnapshot>(initialSynthesisSnapshot);

  const onTranscriptChangeRef = useRef(onTranscriptChange);
  onTranscriptChangeRef.current = onTranscriptChange;
  const localeRef = useRef<SpeechLocale>(DEFAULT_SPEECH_LOCALE);
  localeRef.current = locale;
  const coordinatorRef = useRef<VoiceCoordinator | null>(null);

  useEffect(() => {
    const coordinator = createVoiceCoordinator({
      locale: localeRef.current,
      autoRead: false,
      onRecognitionState: (snap) => setRecognition(snap),
      onSynthesisState: (snap) => setSynthesis(snap),
      onTranscriptUpdate: (value) => onTranscriptChangeRef.current(value),
    });
    coordinatorRef.current = coordinator;
    setRecognition(coordinator.recognition.getSnapshot());
    setSynthesis(coordinator.synthesis.getSnapshot());

    return () => {
      coordinator.destroy();
      coordinatorRef.current = null;
    };
  }, []);

  const setLocale = useCallback((next: SpeechLocale) => {
    localeRef.current = next;
    setLocaleState(next);
    coordinatorRef.current?.recognition.setLocale(next);
  }, []);

  const startListening = useCallback((baseText: string) => {
    return coordinatorRef.current?.recognition.start({
      locale: localeRef.current,
      baseText,
    }) ?? false;
  }, []);

  const stopListening = useCallback(() => {
    coordinatorRef.current?.recognition.stop();
  }, []);

  const abortListening = useCallback(() => {
    coordinatorRef.current?.recognition.abort();
  }, []);

  const setAutoRead = useCallback((enabled: boolean) => {
    coordinatorRef.current?.synthesis.setAutoRead(enabled);
  }, []);

  const toggleSpeak = useCallback((key: string, text: string) => {
    const synth = coordinatorRef.current?.synthesis;
    if (!synth) return;
    const current = synth.getSnapshot();
    if (current.activeKey === key && current.status === 'speaking') {
      synth.stop();
      return;
    }
    synth.speak(key, text, resolveSpeechOutputLocale(text, localeRef.current));
  }, []);

  const maybeAutoSpeak = useCallback((key: string, text: string) => {
    const coordinator = coordinatorRef.current;
    if (!coordinator) return;
    const rec = coordinator.recognition.getSnapshot();
    // Do not interrupt active dictation with automatic playback.
    if (rec.status === 'starting' || rec.status === 'listening' || rec.status === 'processing') {
      return;
    }
    coordinator.synthesis.speakIfNew(key, text, resolveSpeechOutputLocale(text, localeRef.current));
  }, []);

  const markTurnSeen = useCallback((key: string) => {
    coordinatorRef.current?.synthesis.markAlreadySeen(key);
  }, []);

  const resetSpokenHistory = useCallback(() => {
    coordinatorRef.current?.synthesis.resetSpokenHistory();
  }, []);

  const stopSpeaking = useCallback(() => {
    coordinatorRef.current?.synthesis.stop();
  }, []);

  const stopAll = useCallback(() => {
    coordinatorRef.current?.stopAll();
  }, []);

  const clearRecognitionError = useCallback(() => {
    coordinatorRef.current?.recognition.clearError();
  }, []);

  const clearSynthesisError = useCallback(() => {
    coordinatorRef.current?.synthesis.clearError();
  }, []);

  return {
    locale,
    setLocale,
    recognition,
    synthesis,
    startListening,
    stopListening,
    abortListening,
    setAutoRead,
    toggleSpeak,
    maybeAutoSpeak,
    markTurnSeen,
    resetSpokenHistory,
    stopSpeaking,
    stopAll,
    clearRecognitionError,
    clearSynthesisError,
  };
}
