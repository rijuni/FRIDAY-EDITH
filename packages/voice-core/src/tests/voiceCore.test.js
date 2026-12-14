import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_CLIENT_EVENTS,
  VOICE_SERVER_EVENTS,
  VOICE_STATES,
  VoiceSessionClient,
  VoiceTurnTracker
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
