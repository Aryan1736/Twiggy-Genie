import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildTurnSpeechText,
  createVoiceCoordinator,
  detectSpeechRecognition,
  detectSpeechSynthesis,
  mapRecognitionError,
  mergeTranscriptIntoComposer,
  selectBestVoice,
  SpeechRecognitionController,
  SpeechSynthesisController,
  type SpeechRecognitionErrorEventLike,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
  type VoiceEnvironment,
} from '../web/src/voice/speech.ts';
import type { ChatTurnDto, OrderDto, PreviewDisplayDto } from '../web/src/types/contracts.ts';

class MockRecognition implements SpeechRecognitionLike {
  static instances: MockRecognition[] = [];
  lang = '';
  continuous = false;
  interimResults = false;
  maxAlternatives = 1;
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null = null;
  onend: (() => void) | null = null;
  startCalls = 0;
  stopCalls = 0;
  abortCalls = 0;
  throwOnStart = false;

  constructor() {
    MockRecognition.instances.push(this);
  }

  start(): void {
    this.startCalls++;
    if (this.throwOnStart) {
      throw new Error('blocked');
    }
  }

  stop(): void {
    this.stopCalls++;
  }

  abort(): void {
    this.abortCalls++;
  }

  emitStart(): void {
    this.onstart?.();
  }

  emitResults(items: Array<{ transcript: string; isFinal: boolean }>): void {
    const results = items.map((item) => ({
      isFinal: item.isFinal,
      length: 1,
      0: { transcript: item.transcript, confidence: 0.9 },
    }));
    this.onresult?.({ results: Object.assign(results, { length: results.length }) });
  }

  emitError(error: string): void {
    this.onerror?.({ error });
  }

  emitEnd(): void {
    this.onend?.();
  }
}

class MockUtterance implements SpeechSynthesisUtteranceLike {
  text: string;
  lang = '';
  rate = 1;
  pitch = 1;
  volume = 1;
  voice: SpeechSynthesisVoiceLike | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error?: string }) => void) | null = null;

  constructor(text: string) {
    this.text = text;
  }
}

class MockSynthesis implements SpeechSynthesisLike {
  voices: SpeechSynthesisVoiceLike[] = [];
  spoken: MockUtterance[] = [];
  cancelCalls = 0;
  listeners = new Set<() => void>();
  throwOnSpeak = false;

  getVoices(): SpeechSynthesisVoiceLike[] {
    return this.voices;
  }

  speak(utterance: SpeechSynthesisUtteranceLike): void {
    if (this.throwOnSpeak) {
      throw new Error('synthesis failure');
    }
    this.spoken.push(utterance as MockUtterance);
  }

  cancel(): void {
    this.cancelCalls++;
  }

  addEventListener(type: 'voiceschanged', listener: () => void): void {
    if (type === 'voiceschanged') this.listeners.add(listener);
  }

  removeEventListener(type: 'voiceschanged', listener: () => void): void {
    if (type === 'voiceschanged') this.listeners.delete(listener);
  }

  emitVoicesChanged(): void {
    for (const listener of this.listeners) listener();
  }
}

function makeEnv(opts?: { withRecognition?: boolean; withSynthesis?: boolean; prefixed?: boolean }) {
  const synth = opts?.withSynthesis === false ? undefined : new MockSynthesis();
  const ctor = opts?.withRecognition === false ? undefined : MockRecognition;
  const env: VoiceEnvironment = {
    ...(opts?.prefixed
      ? { webkitSpeechRecognition: ctor }
      : { SpeechRecognition: ctor }),
    speechSynthesis: synth,
    SpeechSynthesisUtterance: opts?.withSynthesis === false ? undefined : MockUtterance,
  };
  return { env, synth };
}

test('feature detection distinguishes standard, prefixed, and unsupported recognition', () => {
  MockRecognition.instances = [];
  const standard = detectSpeechRecognition(makeEnv({ withRecognition: true, prefixed: false }).env);
  assert.equal(standard.supported, true);
  assert.equal(standard.isPrefixed, false);

  const prefixed = detectSpeechRecognition(makeEnv({ withRecognition: true, prefixed: true }).env);
  assert.equal(prefixed.supported, true);
  assert.equal(prefixed.isPrefixed, true);

  const none = detectSpeechRecognition(makeEnv({ withRecognition: false }).env);
  assert.equal(none.supported, false);
  assert.equal(none.ctor, null);
});

test('feature detection handles speech synthesis separately from recognition', () => {
  const synthOnly = makeEnv({ withRecognition: false, withSynthesis: true });
  assert.equal(detectSpeechRecognition(synthOnly.env).supported, false);
  assert.equal(detectSpeechSynthesis(synthOnly.env).supported, true);

  const recOnly = makeEnv({ withRecognition: true, withSynthesis: false });
  assert.equal(detectSpeechRecognition(recOnly.env).supported, true);
  assert.equal(detectSpeechSynthesis(recOnly.env).supported, false);
});

test('start and stop recognition transition cleanly and only report listening after onstart', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const statuses: string[] = [];
  const controller = new SpeechRecognitionController({
    env,
    onStateChange: (snap) => statuses.push(snap.status),
  });

  assert.equal(controller.getSnapshot().status, 'idle');
  assert.equal(controller.start({ locale: 'en-IN', baseText: '' }), true);
  const instance = MockRecognition.instances[0]!;
  assert.equal(instance.startCalls, 1);
  assert.equal(instance.lang, 'en-IN');
  // Must not claim listening before browser onstart event.
  assert.equal(controller.getSnapshot().status, 'starting');

  instance.emitStart();
  assert.equal(controller.getSnapshot().status, 'listening');

  controller.stop();
  assert.equal(instance.stopCalls, 1);
  assert.equal(controller.getSnapshot().status, 'processing');

  instance.emitEnd();
  assert.equal(controller.getSnapshot().status, 'idle');
  assert.deepEqual(statuses, ['starting', 'listening', 'processing', 'idle']);
  controller.destroy();
});

test('interim and final transcripts preserve existing composer text and enforce maxLength', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const updates: string[] = [];
  const controller = new SpeechRecognitionController({
    env,
    onTranscriptUpdate: (value) => updates.push(value),
  });

  controller.start({ locale: 'en-IN', baseText: 'No peanuts please' });
  const instance = MockRecognition.instances[0]!;
  instance.emitStart();

  instance.emitResults([{ transcript: 'show masala dosa', isFinal: false }]);
  assert.equal(updates.at(-1), 'No peanuts please show masala dosa');

  instance.emitResults([
    { transcript: 'show veg masala dosa', isFinal: true },
    { transcript: 'under 300', isFinal: false },
  ]);
  assert.equal(updates.at(-1), 'No peanuts please show veg masala dosa under 300');

  // When session ends, finalized text is kept and trailing interim text is dropped.
  instance.emitEnd();
  assert.equal(updates.at(-1), 'No peanuts please show veg masala dosa');

  const truncated = mergeTranscriptIntoComposer('a'.repeat(1995), 'b'.repeat(20), '', 2000);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.value.length, 2000);
  controller.destroy();
});

test('permission and recognition errors map to actionable messages and keep text fallback usable', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const controller = new SpeechRecognitionController({ env });

  assert.match(mapRecognitionError('not-allowed').message, /permission/i);
  assert.match(mapRecognitionError('audio-capture').message, /microphone/i);
  assert.match(mapRecognitionError('no-speech').message, /No speech/i);
  assert.match(mapRecognitionError('network').message, /network/i);
  assert.match(mapRecognitionError('service-not-allowed').message, /unavailable/i);

  controller.start({ locale: 'en-IN', baseText: 'typed draft' });
  const instance = MockRecognition.instances[0]!;
  instance.emitStart();
  instance.emitError('not-allowed');
  instance.emitEnd();

  const snap = controller.getSnapshot();
  assert.equal(snap.status, 'error');
  assert.equal(snap.error?.code, 'not-allowed');
  assert.equal(snap.mergedText, 'typed draft');

  controller.clearError();
  assert.equal(controller.getSnapshot().status, 'idle');
  controller.destroy();
});

test('unexpected recognition termination resets cleanly and preserves finalized words', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const updates: string[] = [];
  const controller = new SpeechRecognitionController({
    env,
    onTranscriptUpdate: (value) => updates.push(value),
  });

  controller.start({ locale: 'hi-IN', baseText: '' });
  const instance = MockRecognition.instances[0]!;
  instance.emitStart();
  instance.emitResults([{ transcript: 'mujhe biryani chahiye', isFinal: true }]);
  // Browser ends without caller invoking stop().
  instance.emitEnd();

  assert.equal(controller.getSnapshot().status, 'idle');
  assert.equal(updates.at(-1), 'mujhe biryani chahiye');
  controller.destroy();
});

test('repeated start/stop actions prevent concurrent recognition sessions', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const controller = new SpeechRecognitionController({ env });

  assert.equal(controller.start({ locale: 'en-IN', baseText: '' }), true);
  assert.equal(controller.start({ locale: 'en-IN', baseText: '' }), false);
  assert.equal(MockRecognition.instances.length, 1);

  const instance = MockRecognition.instances[0]!;
  instance.emitStart();
  controller.stop();
  controller.stop();
  assert.equal(instance.stopCalls, 1);

  // Starting while processing must still be rejected until onend.
  assert.equal(controller.start({ locale: 'en-IN', baseText: '' }), false);
  instance.emitEnd();
  assert.equal(controller.getSnapshot().status, 'idle');
  controller.destroy();
});

test('recognition never auto-submits "yes" or "haan" and preserves safety-critical text verbatim', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  let updated = '';
  const controller = new SpeechRecognitionController({
    env,
    onTranscriptUpdate: (value) => {
      updated = value;
    },
  });

  controller.start({ locale: 'hi-IN', baseText: '' });
  const instance = MockRecognition.instances[0]!;
  instance.emitStart();
  instance.emitResults([{ transcript: 'haan yes no peanuts under 250', isFinal: true }]);
  instance.emitEnd();

  // Exact text preserved for manual review and explicit submission.
  assert.equal(updated, 'haan yes no peanuts under 250');
  controller.destroy();
});

test('English and Hindi locale selection applies to recognition and voice selection', () => {
  const voices: SpeechSynthesisVoiceLike[] = [
    { name: 'US English', lang: 'en-US', default: true },
    { name: 'India English', lang: 'en-IN' },
    { name: 'Hindi India', lang: 'hi-IN' },
  ];

  assert.equal(selectBestVoice(voices, 'en-IN')?.name, 'India English');
  assert.equal(selectBestVoice(voices, 'hi-IN')?.name, 'Hindi India');
  assert.equal(selectBestVoice([voices[0]!], 'hi-IN')?.name, 'US English');
  assert.equal(selectBestVoice([], 'en-IN'), null);
});

test('read-aloud start, stop, async voiceschanged, and error handling work cleanly', () => {
  const { env, synth } = makeEnv();
  assert.ok(synth);
  const controller = new SpeechSynthesisController({ env, autoRead: false });

  // Initially disabled by default.
  assert.equal(controller.getSnapshot().autoRead, false);
  assert.equal(controller.speakIfNew('msg-1', 'Hello!', 'en-IN'), false);

  // Async voices load.
  synth.voices = [{ name: 'Ravi', lang: 'en-IN' }];
  synth.emitVoicesChanged();

  assert.equal(controller.speak('msg-1', 'Here are two dosa options.', 'en-IN'), true);
  const utterance = synth.spoken[0]!;
  assert.equal(utterance.voice?.name, 'Ravi');
  // Not marked speaking until onstart fires.
  assert.equal(controller.getSnapshot().status, 'idle');

  utterance.onstart?.();
  assert.equal(controller.getSnapshot().status, 'speaking');
  assert.equal(controller.getSnapshot().activeKey, 'msg-1');

  controller.stop();
  assert.equal(synth.cancelCalls >= 1, true);
  assert.equal(controller.getSnapshot().status, 'idle');
  assert.equal(controller.getSnapshot().activeKey, null);

  controller.destroy();
});

test('duplicate playback is prevented and auto-read speaks settled response once', () => {
  const { env, synth } = makeEnv();
  assert.ok(synth);
  const controller = new SpeechSynthesisController({ env, autoRead: true });

  assert.equal(controller.speakIfNew('msg-1', 'First reply', 'en-IN'), true);
  const first = synth.spoken[0]!;
  first.onstart?.();

  // Duplicate active playback ignored.
  assert.equal(controller.speak('msg-1', 'First reply', 'en-IN'), false);
  first.onend?.();

  // Already-seen key not auto-read twice.
  assert.equal(controller.speakIfNew('msg-1', 'First reply', 'en-IN'), false);
  assert.equal(synth.spoken.length, 1);

  // Playing a second message cancels the first cleanly.
  assert.equal(controller.speak('msg-2', 'Second reply', 'en-IN'), true);
  const cancelsBefore = synth.cancelCalls;
  assert.equal(controller.speak('msg-3', 'Third reply', 'en-IN'), true);
  assert.equal(synth.cancelCalls > cancelsBefore, true);

  controller.destroy();
});

test('recognition and playback are mutually exclusive via coordinator', () => {
  MockRecognition.instances = [];
  const { env, synth } = makeEnv();
  assert.ok(synth);
  const coordinator = createVoiceCoordinator({ env });

  // Start speaking first, then start recognition -> synthesis must stop.
  coordinator.synthesis.speak('msg-1', 'Reading response', 'en-IN');
  synth.spoken[0]!.onstart?.();
  assert.equal(coordinator.synthesis.getSnapshot().status, 'speaking');

  coordinator.recognition.start({ locale: 'en-IN', baseText: '' });
  assert.equal(coordinator.synthesis.getSnapshot().status, 'idle');

  const rec = MockRecognition.instances[0]!;
  rec.emitStart();
  assert.equal(coordinator.recognition.getSnapshot().status, 'listening');

  // Start speaking while listening -> recognition must abort.
  coordinator.synthesis.speak('msg-2', 'Another response', 'en-IN');
  assert.equal(rec.abortCalls, 1);
  assert.equal(coordinator.recognition.getSnapshot().status, 'idle');

  coordinator.destroy();
});

test('conversation switch, logout/account switch, and unmount cleanup stop all audio', () => {
  MockRecognition.instances = [];
  const { env, synth } = makeEnv();
  assert.ok(synth);
  const coordinator = createVoiceCoordinator({ env, autoRead: true });

  coordinator.recognition.start({ locale: 'en-IN', baseText: '' });
  const rec = MockRecognition.instances[0]!;
  rec.emitStart();

  coordinator.stopAll();
  assert.equal(rec.abortCalls, 1);
  assert.equal(coordinator.recognition.getSnapshot().status, 'idle');

  coordinator.synthesis.speak('msg-account-1', 'Private summary', 'en-IN');
  synth.spoken[0]!.onstart?.();
  coordinator.stopAll();
  coordinator.synthesis.resetSpokenHistory();
  assert.equal(coordinator.synthesis.getSnapshot().status, 'idle');

  // After resetSpokenHistory (logout/account switch), same key in new session can play if needed.
  assert.equal(coordinator.synthesis.speakIfNew('msg-account-1', 'Fresh account summary', 'en-IN'), true);

  coordinator.destroy();
  assert.equal(synth.listeners.size, 0);
  assert.equal(coordinator.recognition.start({ locale: 'en-IN', baseText: '' }), false);
});

test('unsupported browser falls back gracefully without throwing', () => {
  const { env } = makeEnv({ withRecognition: false, withSynthesis: false });
  const coordinator = createVoiceCoordinator({ env });

  assert.equal(coordinator.recognition.getSnapshot().status, 'unsupported');
  assert.equal(coordinator.synthesis.getSnapshot().status, 'unsupported');
  assert.equal(coordinator.recognition.start({ locale: 'en-IN', baseText: 'hello' }), false);
  assert.equal(coordinator.synthesis.speak('msg-1', 'hello', 'en-IN'), false);
  coordinator.destroy();
});

test('buildTurnSpeechText excludes provisional turns, tool traces, IDs, and internal errors', () => {
  const preview: PreviewDisplayDto = {
    preview_id: 'prev-secret-uuid',
    prompt_id: 'prompt-secret-uuid',
    approval_step: 2,
    confirmations_required: 2,
    simulated: true,
    address: '12 MG Road',
    expires_at: '2026-12-22T12:10:00.000Z',
    cart: {
      id: 'cart-1',
      version: 2,
      restaurant_id: 'R085',
      items: [
        {
          dish: {
            id: 'D2114',
            restaurant_id: 'R085',
            name: 'Family Thali',
            veg_type: 'veg',
            jain_friendly: false,
            allergens: [],
            price: 1200,
            prep_minutes: 20,
            rating: 4.5,
            spice_level: 2,
            eta_minutes: 30,
          },
          quantity: 2,
          line_total: 2400,
        },
      ],
      total: 2400,
      warnings: [],
    },
  };

  const order: OrderDto = {
    id: 'ord-secret-uuid',
    status: 'PREPARING',
    simulated: true,
    restaurant_id: 'R085',
    restaurant_name: 'Dakshin Kitchen',
    city: 'Bengaluru',
    address: '12 MG Road',
    total: 2400,
    eta_minutes: 30,
    created_at: '2026-12-22T12:00:00.000Z',
    estimated_delivery_at: '2026-12-22T12:30:00.000Z',
    items: [{ dish_id: 'D2114', name: 'Family Thali', quantity: 2, unit_price: 1200, line_total: 2400 }],
    events: [{ status: 'PREPARING', occurred_at: '2026-12-22T12:05:00.000Z' }],
  };

  const processingTurn: ChatTurnDto = {
    conversation_id: 'c1',
    message_id: 'm1',
    sequence: 1,
    message: 'Show my order',
    status: 'processing',
    events: [
      {
        id: 'f1',
        conversation_id: 'c1',
        message_id: 'm1',
        index: 0,
        event: { type: 'assistant', text: 'Provisional fragment' },
      },
    ],
  };
  assert.equal(buildTurnSpeechText(processingTurn), null);

  const settledTurn: ChatTurnDto = {
    conversation_id: 'c1',
    message_id: 'm2',
    sequence: 2,
    message: 'Review my order',
    status: 'settled',
    events: [
      {
        id: 'f2',
        conversation_id: 'c1',
        message_id: 'm2',
        index: 0,
        event: {
          type: 'tool',
          call_id: 'call-1',
          name: 'preview_order',
          outcome: 'success',
          duration_ms: 42,
        },
      },
      {
        id: 'f3',
        conversation_id: 'c1',
        message_id: 'm2',
        index: 1,
        event: { type: 'assistant', text: 'I prepared your preview.' },
      },
      {
        id: 'f4',
        conversation_id: 'c1',
        message_id: 'm2',
        index: 2,
        event: { type: 'high_value_approval', preview },
      },
      {
        id: 'f5',
        conversation_id: 'c1',
        message_id: 'm2',
        index: 3,
        event: { type: 'order', order },
      },
      {
        id: 'f6',
        conversation_id: 'c1',
        message_id: 'm2',
        index: 4,
        event: { type: 'error', code: 'INTERNAL_SECRET', message: 'Bearer secret-token', outcome: 'rejected' },
      },
    ],
  };

  const spoken = buildTurnSpeechText(settledTurn, { [order.id]: order });
  assert.ok(spoken);
  assert.match(spoken, /I prepared your preview\./);
  assert.match(spoken, /Second confirmation required/);
  assert.match(spoken, /2400 rupees/);
  assert.match(spoken, /Dakshin Kitchen is being prepared/);
  assert.doesNotMatch(spoken, /prev-secret-uuid/);
  assert.doesNotMatch(spoken, /prompt-secret-uuid/);
  assert.doesNotMatch(spoken, /ord-secret-uuid/);
  assert.doesNotMatch(spoken, /preview_order/);
  assert.doesNotMatch(spoken, /INTERNAL_SECRET/);
  assert.doesNotMatch(spoken, /Bearer/);
});

test('late recognition callbacks after abort cannot mutate a newer session', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const updates: string[] = [];
  const controller = new SpeechRecognitionController({
    env,
    onTranscriptUpdate: (val) => updates.push(val),
  });

  controller.start({ locale: 'en-IN', baseText: 'draft' });
  const first = MockRecognition.instances[0]!;
  first.emitStart();
  controller.abort();

  // Rapid restart into a second session.
  assert.equal(controller.start({ locale: 'hi-IN', baseText: 'new draft' }), true);
  const second = MockRecognition.instances[1]!;
  second.emitStart();

  // Stale callbacks from session 1 must be ignored completely.
  first.emitResults([{ transcript: 'STALE_WORDS', isFinal: true }]);
  first.emitError('network');
  first.emitEnd();

  assert.equal(controller.getSnapshot().status, 'listening');
  assert.equal(controller.getSnapshot().error, null);
  assert.equal(updates.includes('draft STALE_WORDS'), false);
  assert.equal(updates.includes('new draft STALE_WORDS'), false);

  second.emitResults([{ transcript: 'fresh text', isFinal: true }]);
  assert.equal(updates.at(-1), 'new draft fresh text');
  controller.destroy();
});

test('stalled permission/start timeout aborts cleanly instead of hanging in processing', async () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const controller = new SpeechRecognitionController({ env });

  assert.equal(controller.start({ locale: 'en-IN', baseText: 'keep me', maxDurationMs: 25 }), true);
  const instance = MockRecognition.instances[0]!;
  // Never emit onstart (simulates stalled permission prompt).
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(instance.abortCalls, 1);
  assert.equal(instance.stopCalls, 0);
  const snap = controller.getSnapshot();
  assert.equal(snap.status, 'error');
  assert.equal(snap.error?.code, 'start-timeout');
  assert.equal(snap.mergedText, 'keep me');
  controller.destroy();
});

test('setLocale aborts an active session so recognition never continues under a stale locale', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const controller = new SpeechRecognitionController({ env, locale: 'en-IN' });

  controller.start({ locale: 'en-IN', baseText: '' });
  const instance = MockRecognition.instances[0]!;
  instance.emitStart();
  assert.equal(controller.getSnapshot().status, 'listening');

  controller.setLocale('hi-IN');
  assert.equal(instance.abortCalls, 1);
  assert.equal(controller.getSnapshot().status, 'idle');
  assert.equal(controller.getSnapshot().locale, 'hi-IN');
  controller.destroy();
});

test('switching utterances resets speaking status until new onstart and ignores late callbacks', () => {
  const { env, synth } = makeEnv();
  assert.ok(synth);
  const controller = new SpeechSynthesisController({ env, autoRead: true });

  // Simulate synchronous canceled error inside synth.cancel().
  const origCancel = synth.cancel.bind(synth);
  let activeUtterance: MockUtterance | undefined;
  synth.cancel = () => {
    origCancel();
    activeUtterance?.onerror?.({ error: 'canceled' });
  };

  assert.equal(controller.speak('msg-1', 'First message', 'en-IN'), true);
  activeUtterance = synth.spoken[0]!;
  activeUtterance.onstart?.();
  assert.equal(controller.getSnapshot().status, 'speaking');

  // Start msg-2 while msg-1 is speaking: must NOT claim speaking until msg-2 emits onstart.
  assert.equal(controller.speak('msg-2', 'Second message', 'en-IN'), true);
  assert.equal(controller.getSnapshot().activeKey, 'msg-2');
  assert.equal(controller.getSnapshot().status, 'idle');

  const second = synth.spoken[1]!;
  // Stale callback from msg-1 must not touch msg-2.
  activeUtterance.onend?.();
  assert.equal(controller.getSnapshot().activeKey, 'msg-2');

  second.onstart?.();
  assert.equal(controller.getSnapshot().status, 'speaking');

  // Explicit replay after end is allowed, while duplicate auto-read is blocked.
  second.onend?.();
  assert.equal(controller.speakIfNew('msg-2', 'Second message', 'en-IN'), false);
  assert.equal(controller.speak('msg-2', 'Second message', 'en-IN'), true);
  controller.destroy();
});

test('all safety-critical spoken phrases remain editable text and never trigger submission', () => {
  MockRecognition.instances = [];
  const { env } = makeEnv();
  const phrases = [
    'yes',
    'haan',
    'no',
    'nahi',
    'do not order',
    'no peanuts',
    'under 300 rupees',
    'add two',
  ];

  for (const phrase of phrases) {
    let latest = '';
    const controller = new SpeechRecognitionController({
      env,
      onTranscriptUpdate: (val) => {
        latest = val;
      },
    });
    controller.start({ locale: 'en-IN', baseText: '' });
    const instance = MockRecognition.instances.at(-1)!;
    instance.emitStart();
    instance.emitResults([{ transcript: phrase, isFinal: true }]);
    instance.emitEnd();
    assert.equal(latest, phrase);
    controller.destroy();
  }
});
