import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SpeechSentenceChunker,
  VOICE_CLIENT_EVENTS,
  VOICE_SERVER_EVENTS,
  VOICE_STATES,
  VadTurnDetector,
  VoiceSessionClient,
  VoiceTurnTracker,
  detectTextLanguage,
  normalizeSpeechText
} from '../index.js';

class MockWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this.sent = [];
    this.listeners = new Map();
    MockWebSocket.instances.push(this);
  }
  addEventListener(ev, fn) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, []);
    this.listeners.get(ev).push(fn);
  }
  emit(ev, payload) {
    for (const fn of this.listeners.get(ev) || []) fn(payload);
  }
  send(str) {
    this.sent.push(JSON.parse(str));
  }
  close() {
    this.readyState = 3;
    this.emit('close', {});
  }
}
MockWebSocket.instances = [];

test('VoiceTurnTracker enforces monotonic turnId and discards stale/interrupted frames', () => {
  const tracker = new VoiceTurnTracker();
  const t1 = tracker.beginTurn();
  assert.equal(t1, 1);
  assert.equal(tracker.acceptAudioFrame(t1, 1), true);
  assert.equal(tracker.acceptAudioFrame(t1, 1), false); // Duplicate seq blocked
  assert.equal(tracker.acceptAudioFrame(t1, 2), true);

  const interrupted = tracker.interruptCurrentTurn();
  assert.equal(interrupted, 1);
  assert.equal(tracker.acceptAudioFrame(t1, 3), false); // Stale frame blocked after barge-in

  const t2 = tracker.beginTurn();
  assert.equal(t2, 2);
  assert.equal(tracker.acceptAudioFrame(t1, 4), false); // Previous turn stays blocked
  assert.equal(tracker.acceptAudioFrame(t2, 1), true);
});

test('VoiceSessionClient manages 8-state flow, barge-in interrupt, stale audio drop, and clean disconnect', () => {
  MockWebSocket.instances = [];
  const states = [];
  const events = [];

  const client = new VoiceSessionClient({
    url: 'ws://localhost:3000/v1/friday/voice/ws',
    createSocket: (url) => new MockWebSocket(url),
    reconnectDelaysMs: [10, 20],
    onStateChange: (s) => states.push(s),
    onEvent: (e) => events.push(e)
  });

  const ws = client.connect();
  ws.emit('message', { data: JSON.stringify({ type: VOICE_SERVER_EVENTS.SESSION_READY, sessionId: 'vs-1' }) });
  assert.equal(client.sessionId, 'vs-1');

  const turnId = client.startTurn({ activationMode: 'wake_word', languageMode: 'hi' });
  assert.equal(turnId, 1);
  assert.equal(client.state, VOICE_STATES.WAKE_WORD_DETECTED);

  ws.emit('message', { data: JSON.stringify({ type: VOICE_SERVER_EVENTS.STATE_CHANGE, state: VOICE_STATES.SPEAKING, turnId }) });
  assert.equal(client.state, VOICE_STATES.SPEAKING);

  ws.emit('message', { data: JSON.stringify({ type: VOICE_SERVER_EVENTS.TTS_AUDIO, turnId, seq: 1, chunkBase64: 'AAA=' }) });
  assert.equal(events.some((e) => e.type === VOICE_SERVER_EVENTS.TTS_AUDIO && e.seq === 1), true);

  // User interrupts mid-sentence -> client stops accepting further seq for turnId=1 immediately
  client.interrupt();
  assert.equal(client.state, VOICE_STATES.INTERRUPTED);
  assert.ok(ws.sent.some((m) => m.type === VOICE_CLIENT_EVENTS.INTERRUPT && m.turnId === 1));

  ws.emit('message', { data: JSON.stringify({ type: VOICE_SERVER_EVENTS.TTS_AUDIO, turnId: 1, seq: 2, chunkBase64: 'BBB=' }) });
  assert.equal(events.some((e) => e.type === VOICE_SERVER_EVENTS.TTS_AUDIO && e.seq === 2), false);

  client.disconnect();
  assert.equal(client.state, VOICE_STATES.IDLE);
});

test('SpeechSentenceChunker handles English, Hindi Devanagari danda, mixed text, Markdown, incomplete fragments, and long responses', () => {
  const cleaned = normalizeSpeechText('# Title\n**Hello** [Report](https://example.com/a) ```js\nconst x=1;\n```');
  assert.ok(!cleaned.includes('#') && !cleaned.includes('https://'));
  assert.ok(cleaned.includes('Title') && cleaned.includes('Report') && cleaned.includes('code snippet omitted'));

  const chunker = new SpeechSentenceChunker({ minChunkChars: 18, maxChunkChars: 80 });

  // Incomplete fragments must NOT emit mid-word
  assert.deepEqual(chunker.push('Hello '), []);
  assert.deepEqual(chunker.push('world, this is a full '), []);
  const firstReady = chunker.push('English sentence. ');
  assert.equal(firstReady.length, 1);
  assert.equal(firstReady[0].language, 'en');
  assert.equal(firstReady[0].text, 'Hello world, this is a full English sentence.');

  // Hindi Devanagari with । delimiter
  const hindiReady = chunker.push('नमस्ते, आज मौसम बहुत अच्छा है। ');
  assert.equal(hindiReady.length, 1);
  assert.equal(hindiReady[0].language, 'hi');
  assert.ok(hindiReady[0].text.endsWith('।'));

  // Very short fragments merge with following sentence cleanly
  assert.deepEqual(chunker.push('OK. '), []);
  const merged = chunker.push('Let us proceed with deployment right now. ');
  assert.equal(merged.length, 1);
  assert.ok(merged[0].text.startsWith('OK. Let us proceed'));

  // Mixed English + Hindi detection
  assert.equal(detectTextLanguage('कल morning 10 AM को meeting है।'), 'mixed');

  // Long unpunctuated response splits safely at word boundaries
  const longText = 'word '.repeat(25).trim();
  const longSegs = chunker.push(longText);
  assert.ok(longSegs.length >= 1);
  for (const seg of longSegs) {
    assert.ok(seg.text.length <= 80);
    assert.ok(!seg.text.startsWith('ord')); // never sliced mid-word
  }
  const flushed = chunker.flush();
  assert.ok(flushed.length >= 1);
});

test('VadTurnDetector handles pre-speech buffer, 700ms silence threshold, natural pauses, click rejection, and maxUtterance timeout', () => {
  const detector = new VadTurnDetector({
    silenceThresholdMs: 700,
    minSpeechMs: 200,
    preSpeechBufferMs: 128,
    postSpeechBufferMs: 64,
    maxUtteranceMs: 2000,
    frameDurationMs: 32,
    vadSensitivity: 0.5
  });

  // 1. Short noise click (1 frame = 32ms < 200ms) followed by silence -> discarded locally
  const clickOut = detector.processFrame({ frame: 'click', probability: 0.85 });
  assert.equal(clickOut.length, 0);
  let discarded = false;
  for (let i = 0; i < 8; i += 1) {
    const res = detector.processFrame({ frame: `quiet_${i}`, probability: 0.05 });
    if (res.some((e) => e.type === 'speech_discard')) discarded = true;
  }
  assert.equal(discarded, true);

  // 2. Normal speech preceded by silence keeps pre-speech frames & bridges natural 400ms mid-sentence pause
  detector.processFrame({ frame: 'lead_1', probability: 0.05 });
  detector.processFrame({ frame: 'lead_2', probability: 0.08 });

  let startEv = null;
  for (let i = 0; i < 8; i += 1) {
    const res = detector.processFrame({ frame: `sp_${i}`, probability: 0.9 });
    const found = res.find((e) => e.type === 'speech_start');
    if (found) startEv = found;
  }
  assert.ok(startEv);
  assert.ok(startEv.bufferedFrames.includes('lead_1'));

  // 384ms conversational pause (< 700ms) must NOT trigger speech_end
  for (let i = 0; i < 12; i += 1) {
    const res = detector.processFrame({ frame: `pause_${i}`, probability: 0.05 });
    assert.equal(res.some((e) => e.type === 'speech_end'), false);
  }

  // User continues speaking (e.g., mixed EN/HI clause) -> resets silence clock
  const resumeRes = detector.processFrame({ frame: 'hindi_cont', probability: 0.88 });
  assert.equal(resumeRes.some((e) => e.type === 'speech_frame'), true);

  // Extended 704ms silence (>= 700ms) -> cleanly closes utterance
  let endEv = null;
  for (let i = 0; i < 25; i += 1) {
    const res = detector.processFrame({ frame: `end_sil_${i}`, probability: 0.02 });
    const found = res.find((e) => e.type === 'speech_end');
    if (found) {
      endEv = found;
      break;
    }
  }
  assert.ok(endEv);
  assert.equal(endEv.reason, 'silence_timeout');

  // 3. Long continuous speech hits configurable maxUtteranceMs cleanly
  let timeoutEnd = null;
  for (let i = 0; i < 75; i += 1) {
    const res = detector.processFrame({ frame: `long_${i}`, probability: 0.92 });
    const found = res.find((e) => e.type === 'speech_end');
    if (found) {
      timeoutEnd = found;
      break;
    }
  }
  assert.ok(timeoutEnd);
  assert.equal(timeoutEnd.reason, 'max_utterance_timeout');
});

test('VadTurnDetector enforces barge-in latency and filters acoustic speaker echo when AEC is absent', () => {
  const detector = new VadTurnDetector({
    echoCancellationActive: false,
    interruptionSensitivity: 0.65,
    interruptionMinFrames: 3,
    frameDurationMs: 32
  });

  // Loud Friday speaker output bleeds weakly into mic (low RMS ratio & moderate prob) -> suppressed!
  for (let i = 0; i < 6; i += 1) {
    const res = detector.processFrame({
      frame: `echo_${i}`,
      probability: 0.78,
      rms: 0.06,
      isAssistantSpeaking: true,
      assistantOutputRms: 0.14
    });
    assert.equal(res.some((e) => e.type === 'barge_in'), false);
  }

  // Real user speaks over playback (high prob + stronger voice RMS) -> barge_in triggers cleanly once
  let bargeInCount = 0;
  for (let i = 0; i < 6; i += 1) {
    const res = detector.processFrame({
      frame: `user_interrupt_${i}`,
      probability: 0.91,
      rms: 0.19,
      isAssistantSpeaking: true,
      assistantOutputRms: 0.14
    });
    for (const ev of res) {
      if (ev.type === 'barge_in') {
        bargeInCount += 1;
        assert.ok(ev.bufferedFrames.includes('user_interrupt_0'));
      }
    }
  }
  assert.equal(bargeInCount, 1); // Duplicate barge-in strictly prevented for same playback turn
});
