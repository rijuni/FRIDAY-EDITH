import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { app } from '../app.js';
import { prisma } from '../repositories/prisma.js';
import { validateOutboundUrl } from '../security/ssrf.js';
import { providerKeyService } from '../modules/secrets/providerKey.service.js';
import { attachVoiceWebSocketServer } from '../modules/voice/voiceSessionManager.js';
import { DeepgramSttProvider } from '../modules/voice/stt/deepgramStt.adapter.js';
import { AzureSttProvider } from '../modules/voice/stt/azureStt.adapter.js';
import { SttRouter } from '../modules/voice/stt/sttRouter.js';
import { ElevenLabsTtsProvider } from '../modules/voice/tts/elevenlabsTts.adapter.js';
import { AzureTtsProvider } from '../modules/voice/tts/azureTts.adapter.js';
import { TtsRouter } from '../modules/voice/tts/ttsRouter.js';

function extractCookieMap(res) {
  const rawList = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const map = {};
  for (const raw of rawList) {
    const [pair] = raw.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) map[pair.slice(0, eq).trim()] = decodeURIComponent(pair.slice(eq + 1).trim());
  }
  return map;
}

function buildCookieHeader(cookieMap) {
  return Object.entries(cookieMap)
    .filter(([, val]) => Boolean(val))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('; ');
}

async function registerUser(baseUrl, email, name) {
  const res = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword123!', name })
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  const cookies = extractCookieMap(res);
  return {
    user: body.data.user,
    cookieHeader: buildCookieHeader(cookies),
    accessToken: cookies.friday_access_token,
    headers: {
      'Content-Type': 'application/json',
      Cookie: buildCookieHeader(cookies),
      'X-CSRF-Token': cookies.friday_csrf_token
    }
  };
}

function connectWs({ url, headers = {} }) {
  return new Promise((resolve, reject) => {
    const ws = new globalThis.WebSocket(url, { headers });
    const messages = [];
    ws.addEventListener('message', (ev) => {
      try { messages.push(JSON.parse(ev.data)); } catch { /* ignore */ }
    });
    ws.addEventListener('open', () => resolve({ ws, messages }));
    ws.addEventListener('error', (err) => reject(err));
  });
}

async function waitForMessage(messages, predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for WebSocket message; got: ${JSON.stringify(messages)}`);
}

test('Phase 4.2 Voice Settings API, WebSocket Auth/Origin Isolation, Turn Lifecycle & Barge-In Cancellation', async () => {
  const server = http.createServer(app);
  let abortTriggered = false;
  let capturedTurnFrames = 0;

  const voiceWs = attachVoiceWebSocketServer(server, {
    onAudioFrame: async ({ session }) => {
      capturedTurnFrames = session.audioFrameCount;
    },
    onTurnEnd: async ({ signal, emit, emitState }) => {
      emitState('THINKING');
      signal.addEventListener('abort', () => { abortTriggered = true; });
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          emit({ type: 'assistant.text', text: 'Delayed reply' });
          resolve();
        }, 400);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const wsBaseUrl = `ws://127.0.0.1:${port}/v1/friday/voice/ws`;

  let userAId;
  let userBId;

  try {
    const userA = await registerUser(baseUrl, `voice_a_${Date.now()}@stark.corp`, 'Voice User A');
    const userB = await registerUser(baseUrl, `voice_b_${Date.now()}@stark.corp`, 'Voice User B');
    userAId = userA.user.id;
    userBId = userB.user.id;

    // 1. Default settings + MySQL persistence via PATCH
    const getDef = await fetch(`${baseUrl}/friday/voice/settings`, { headers: userA.headers });
    assert.equal(getDef.status, 200);
    assert.equal((await getDef.json()).data.settings.languageMode, 'auto');

    const patchRes = await fetch(`${baseUrl}/friday/voice/settings`, {
      method: 'PATCH',
      headers: userA.headers,
      body: JSON.stringify({
        languageMode: 'hi',
        speakingSpeed: 1.15,
        wakeWordEnabled: true,
        ttsProvider: 'elevenlabs',
        continuousMode: true,
        vadSensitivity: 0.6,
        silenceThresholdMs: 850,
        minSpeechMs: 240,
        echoCancellationEnabled: true,
        noiseSuppressionEnabled: true,
        autoGainControlEnabled: false,
        interruptionSensitivity: 0.75,
        globalPttShortcut: 'CommandOrControl+Alt+M',
        closeToTray: false,
        startMinimized: true
      })
    });
    assert.equal(patchRes.status, 200);
    const updatedSettings = (await patchRes.json()).data.settings;
    assert.equal(updatedSettings.languageMode, 'hi');
    assert.equal(updatedSettings.speakingSpeed, 1.15);
    assert.equal(updatedSettings.wakeWordEnabled, true);
    assert.equal(updatedSettings.continuousMode, true);
    assert.equal(updatedSettings.silenceThresholdMs, 850);
    assert.equal(updatedSettings.minSpeechMs, 240);
    assert.equal(updatedSettings.autoGainControlEnabled, false);
    assert.equal(updatedSettings.interruptionSensitivity, 0.75);
    assert.equal(updatedSettings.globalPttShortcut, 'CommandOrControl+Alt+M');
    assert.equal(updatedSettings.closeToTray, false);
    assert.equal(updatedSettings.startMinimized, true);

    // Reject out-of-range VAD or invalid shortcut settings cleanly
    const badPatch = await fetch(`${baseUrl}/friday/voice/settings`, {
      method: 'PATCH',
      headers: userA.headers,
      body: JSON.stringify({ silenceThresholdMs: 50 })
    });
    assert.equal(badPatch.status, 400);

    const badShortcut = await fetch(`${baseUrl}/friday/voice/settings`, {
      method: 'PATCH',
      headers: userA.headers,
      body: JSON.stringify({ globalPttShortcut: 'Space' })
    });
    assert.equal(badShortcut.status, 400);

    // 2. Capabilities report without leaking secret values
    const capRes = await fetch(`${baseUrl}/friday/voice/capabilities`, { headers: userA.headers });
    assert.equal(capRes.status, 200);
    const capText = await capRes.text();
    assert.ok(!capText.includes('AIza') && !capText.includes('sk-'));
    const capParsed = JSON.parse(capText);
    assert.equal(capParsed.data.capabilities.vad?.engine, 'silero_vad_v5_onnx');
    assert.equal(capParsed.data.capabilities.vad?.defaultSilenceThresholdMs, 700);

    // 3. Create conversation for User A & verify User B cannot open a voice session against it
    const convRes = await fetch(`${baseUrl}/friday/conversations`, {
      method: 'POST',
      headers: userA.headers,
      body: JSON.stringify({ title: 'Voice Thread' })
    });
    assert.equal(convRes.status, 201);
    const convId = (await convRes.json()).data.conversation.id;

    const foreignSession = await fetch(`${baseUrl}/friday/voice/session`, {
      method: 'POST',
      headers: userB.headers,
      body: JSON.stringify({ conversationId: convId })
    });
    assert.equal(foreignSession.status, 404);

    // 4. Reject unauthenticated and unauthorized-origin WebSocket upgrades
    await assert.rejects(
      () => connectWs({ url: wsBaseUrl }),
      () => true
    );
    await assert.rejects(
      () =>
        connectWs({
          url: wsBaseUrl,
          headers: { Origin: 'https://evil-site.example.com', Cookie: userA.cookieHeader }
        }),
      () => true
    );

    // Reject foreign conversationId on WS upgrade
    await assert.rejects(
      () =>
        connectWs({
          url: `${wsBaseUrl}?conversationId=${encodeURIComponent(convId)}`,
          headers: { Cookie: userB.cookieHeader }
        }),
      () => true
    );

    // 5. Authorized WebSocket session handshake -> turn.start -> audio.frame -> turn.end -> barge-in interrupt
    const { ws, messages } = await connectWs({
      url: `${wsBaseUrl}?conversationId=${encodeURIComponent(convId)}`,
      headers: { Cookie: userA.cookieHeader, Origin: 'http://127.0.0.1:5173' }
    });

    try {
      const readyMsg = await waitForMessage(messages, (m) => m.type === 'session.ready');
      assert.equal(readyMsg.conversationId, convId);
      assert.equal(readyMsg.settings.languageMode, 'hi');

      ws.send(JSON.stringify({ type: 'turn.start', turnId: 1, activationMode: 'ptt', languageMode: 'hi' }));
      await waitForMessage(messages, (m) => m.type === 'state.change' && m.state === 'LISTENING' && m.turnId === 1);

      const samplePcm = Buffer.alloc(320, 1).toString('base64');
      ws.send(JSON.stringify({ type: 'audio.frame', turnId: 1, pcmBase64: samplePcm }));
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(capturedTurnFrames, 1);

      ws.send(JSON.stringify({ type: 'turn.end', turnId: 1 }));
      await waitForMessage(messages, (m) => m.type === 'state.change' && m.state === 'THINKING' && m.turnId === 1);

      // Interrupt mid-flight -> server aborts active AbortController and suppresses delayed turnId=1 output
      ws.send(JSON.stringify({ type: 'turn.interrupt', turnId: 1 }));
      await waitForMessage(messages, (m) => m.type === 'state.change' && m.state === 'INTERRUPTED' && m.turnId === 1);
      // Duplicate interrupt must NOT emit duplicate INTERRUPTED events
      ws.send(JSON.stringify({ type: 'turn.interrupt', turnId: 1 }));
      await new Promise((r) => setTimeout(r, 450));

      assert.equal(abortTriggered, true);
      assert.equal(messages.some((m) => m.type === 'assistant.text' && m.turnId === 1), false);
      assert.equal(messages.filter((m) => m.type === 'state.change' && m.state === 'INTERRUPTED').length, 1);
    } finally {
      ws.close();
    }
  } finally {
    await voiceWs.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    for (const uid of [userAId, userBId].filter(Boolean)) {
      await prisma.userVoiceSetting.deleteMany({ where: { userId: uid } });
      await prisma.auditLog.deleteMany({ where: { userId: uid } });
      await prisma.session.deleteMany({ where: { userId: uid } });
      await prisma.conversation.deleteMany({ where: { userId: uid } });
      await prisma.user.deleteMany({ where: { id: uid } });
    }
  }
});

function createMockUpstreamWs({ shouldFailHandshake = false } = {}) {
  class MockUpstreamSocket extends EventEmitter {
    constructor(url, opts) {
      super();
      this.url = url;
      this.opts = opts;
      this.readyState = 0;
      this.sent = [];
      setTimeout(() => {
        if (shouldFailHandshake) {
          this.readyState = 3;
          this.emit('error', new Error('401 Unauthorized'));
        } else {
          this.readyState = 1;
          this.emit('open');
        }
      }, 5);
    }
    send(data) { this.sent.push(data); }
    close() {
      this.readyState = 3;
      this.emit('close', 1000);
    }
  }
  const created = [];
  const factory = (url, opts) => {
    const inst = new MockUpstreamSocket(url, opts);
    created.push(inst);
    return inst;
  };
  return { factory, created };
}

function createReadableResponse(chunks, { ok = true, status = 200 } = {}) {
  let idx = 0;
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    text: async () => 'Provider rejected',
    body: {
      getReader: () => ({
        read: async () => {
          if (idx >= chunks.length) return { done: true, value: undefined };
          const value = chunks[idx++];
          return { done: false, value };
        },
        cancel: async () => {}
      })
    }
  };
}

test('Phase 4.3 Deepgram & Azure STT Adapters: validation, English/Hindi transcripts, failure, cancellation', async () => {
  // Config validation
  const dg = new DeepgramSttProvider();
  assert.throws(() => dg.validateConfig({ apiKey: '' }), (e) => e.errorCode === 'STT_PROVIDER_NOT_CONFIGURED');

  const az = new AzureSttProvider();
  assert.throws(() => az.validateConfig({ apiKey: 'azure_key_123456', region: 'http://evil.local' }), (e) => e.errorCode === 'STT_PROVIDER_NOT_CONFIGURED');

  // Deepgram Nova-3 streaming partial + final (English & Hindi)
  const { factory: dgFactory, created: dgSockets } = createMockUpstreamWs();
  const dgMock = new DeepgramSttProvider(dgFactory);
  const dgTranscripts = [];
  let dgClosed = false;
  const ac = new AbortController();

  const stream = await dgMock.createStream({
    apiKey: 'dg_test_key_123456',
    languageMode: 'auto',
    sampleRate: 16000,
    signal: ac.signal,
    onTranscript: (ev) => dgTranscripts.push(ev),
    onClose: () => { dgClosed = true; }
  });

  assert.match(dgSockets[0].url, /model=nova-3/);
  assert.match(dgSockets[0].url, /language=multi/);
  assert.equal(stream.pushAudio(Buffer.alloc(320, 7)), true);

  dgSockets[0].emit('message', JSON.stringify({
    is_final: false,
    channel: { detected_language: 'en', alternatives: [{ transcript: 'Hello Fri', confidence: 0.85 }] }
  }));
  dgSockets[0].emit('message', JSON.stringify({
    is_final: true,
    channel: { detected_language: 'hi', alternatives: [{ transcript: 'नमस्ते फ्राइडे', confidence: 0.94 }] }
  }));

  assert.equal(dgTranscripts.length, 2);
  assert.equal(dgTranscripts[0].isFinal, false);
  assert.equal(dgTranscripts[0].language, 'en');
  assert.equal(dgTranscripts[1].isFinal, true);
  assert.equal(dgTranscripts[1].language, 'hi');
  assert.equal(dgTranscripts[1].seq, 2);

  stream.finish();
  assert.ok(dgSockets[0].sent.some((s) => typeof s === 'string' && s.includes('CloseStream')));

  // Abort cancels upstream socket and blocks stale messages
  ac.abort('interrupt');
  dgSockets[0].emit('message', JSON.stringify({
    is_final: true,
    channel: { detected_language: 'en', alternatives: [{ transcript: 'Stale after abort' }] }
  }));
  assert.equal(dgTranscripts.length, 2);
  assert.equal(dgClosed || dgSockets[0].readyState === 3, true);

  // Azure STT streaming partial + final
  const { factory: azFactory, created: azSockets } = createMockUpstreamWs();
  const azMock = new AzureSttProvider(azFactory);
  const azTranscripts = [];
  const azStream = await azMock.createStream({
    apiKey: 'az_test_key_123456',
    region: 'centralindia',
    languageMode: 'auto',
    onTranscript: (ev) => azTranscripts.push(ev)
  });

  assert.match(azSockets[0].url, /centralindia\.stt\.speech\.microsoft\.com/);
  assert.equal(azStream.pushAudio(Buffer.alloc(160, 2)), true);
  azSockets[0].emit('message', 'Path:speech.hypothesis\r\nContent-Type:application/json\r\n\r\n{"Text":"Kal ki","PrimaryLanguage":{"Language":"hi-IN"}}');
  azSockets[0].emit('message', 'Path:speech.phrase\r\nContent-Type:application/json\r\n\r\n{"RecognitionStatus":"Success","DisplayText":"कल की मीटिंग चेक करो।","PrimaryLanguage":{"Language":"hi-IN"}}');
  assert.equal(azTranscripts.length, 2);
  assert.equal(azTranscripts[0].isFinal, false);
  assert.equal(azTranscripts[1].isFinal, true);
  assert.equal(azTranscripts[1].language, 'hi');
  azStream.close();

  // Provider handshake failure surfaces cleanly
  const { factory: failFactory } = createMockUpstreamWs({ shouldFailHandshake: true });
  await assert.rejects(
    () => new DeepgramSttProvider(failFactory).createStream({ apiKey: 'bad_dg_key_1234' }),
    (e) => e.errorCode === 'STT_PROVIDER_UNAVAILABLE'
  );
});

test('Phase 4.3 ElevenLabs & Azure Female TTS Adapters: configurable voice, streaming alignment, interruption & fallback', async () => {
  const prevVoiceEnv = process.env.ELEVENLABS_FEMALE_VOICE_ID;
  delete process.env.ELEVENLABS_FEMALE_VOICE_ID;

  try {
    // Must not hardcode an assumed voice ID when ELEVENLABS_FEMALE_VOICE_ID & user voiceId are unset
    const elUnconfigured = new ElevenLabsTtsProvider();
    assert.throws(
      () => elUnconfigured.validateConfig({ apiKey: 'el_test_key_123456', voiceId: null }),
      (e) => e.errorCode === 'TTS_VOICE_ID_REQUIRED'
    );

    // ElevenLabs streaming preserves 2-byte Int16 PCM alignment across odd byte boundaries
    const elCalls = [];
    const elAdapter = new ElevenLabsTtsProvider(async (url, init) => {
      elCalls.push({ url, body: JSON.parse(init.body) });
      return createReadableResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])]);
    });

    const elChunks = [];
    for await (const frame of elAdapter.synthesizeStream({
      apiKey: 'el_test_key_123456',
      voiceId: 'configured_female_voice',
      text: 'नमस्ते, मैं फ्राइडे हूँ।',
      language: 'hi',
      speakingSpeed: 1.15
    })) {
      assert.equal(frame.chunk.length % 2, 0);
      elChunks.push(frame);
    }
    assert.equal(elCalls[0].body.model_id, 'eleven_flash_v2_5');
    assert.equal(elCalls[0].body.language_code, 'hi');
    assert.equal(elChunks.reduce((acc, c) => acc + c.chunk.length, 0), 6);

    // Azure AvaMultilingualNeural SSML escaping & Hindi <lang> tagging
    const azCalls = [];
    const azAdapter = new AzureTtsProvider(async (url, init) => {
      azCalls.push({ url, ssml: init.body });
      return createReadableResponse([new Uint8Array([10, 20, 30, 40])]);
    });

    const azChunks = [];
    for await (const frame of azAdapter.synthesizeStream({
      apiKey: 'az_test_key_123456',
      region: 'centralindia',
      text: 'Checking <report> & नमस्ते',
      language: 'hi',
      speakingSpeed: 1.1
    })) {
      azChunks.push(frame);
    }
    assert.match(azCalls[0].ssml, /en-US-AvaMultilingualNeural/);
    assert.match(azCalls[0].ssml, /<lang xml:lang="hi-IN">/);
    assert.ok(azCalls[0].ssml.includes('&lt;report&gt; &amp; नमस्ते'));
    assert.equal(azChunks.length, 1);

    // Interruption via AbortController halts streaming immediately
    const ac = new AbortController();
    const abortableAdapter = new AzureTtsProvider(async () =>
      createReadableResponse([new Uint8Array([1, 2]), new Uint8Array([3, 4]), new Uint8Array([5, 6])])
    );
    const interruptedChunks = [];
    for await (const frame of abortableAdapter.synthesizeStream({
      apiKey: 'az_test_key_123456',
      region: 'eastus',
      text: 'Long stream test',
      signal: ac.signal
    })) {
      interruptedChunks.push(frame);
      ac.abort('barge_in');
    }
    assert.equal(interruptedChunks.length, 1);

    // TtsRouter falls back from failing ElevenLabs to Azure BEFORE emitting first audio byte
    const router = new TtsRouter({
      providers: {
        elevenlabs: new ElevenLabsTtsProvider(async () => createReadableResponse([], { ok: false, status: 503 })),
        azure: azAdapter
      }
    });
    router.resolveCredentials = async (id) =>
      id === 'elevenlabs'
        ? { apiKey: 'el_key_123456', voiceId: 'female_voice_id' }
        : { apiKey: 'az_key_123456', region: 'eastus', voiceId: 'en-US-AvaMultilingualNeural' };

    const routedChunks = [];
    for await (const frame of router.synthesizeTurnStream({
      userId: 'u_test',
      preferredProvider: 'elevenlabs',
      text: 'Hello from fallback'
    })) {
      routedChunks.push(frame);
    }
    assert.equal(routedChunks[0].provider, 'azure');
  } finally {
    if (prevVoiceEnv === undefined) delete process.env.ELEVENLABS_FEMALE_VOICE_ID;
    else process.env.ELEVENLABS_FEMALE_VOICE_ID = prevVoiceEnv;
  }
});

test('Phase 4.3 Security & Live WS Pipeline: Vault keys, SSRF WSS guard, streaming STT + chunked female TTS', async () => {
  // SSRF WebSocket + domain allowlist verification
  validateOutboundUrl('wss://api.deepgram.com/v1/listen', ['api.deepgram.com'], { allowWebSockets: true });
  assert.throws(
    () => validateOutboundUrl('wss://evil.example.com/v1/listen', ['api.deepgram.com'], { allowWebSockets: true }),
    (e) => e.errorCode === 'SSRF_BLOCKED'
  );
  assert.throws(
    () => validateOutboundUrl('wss://127.0.0.1:8080/ws', null, { allowWebSockets: true }),
    (e) => e.errorCode === 'SSRF_BLOCKED'
  );

  const server = http.createServer(app);
  const { factory: dgFactory, created: dgSockets } = createMockUpstreamWs();
  const mockSttRouter = new SttRouter({ providers: { deepgram: new DeepgramSttProvider(dgFactory) } });
  mockSttRouter.resolveCredentials = async () => ({ apiKey: 'dg_vault_secret_12345' });

  const mockTtsRouter = new TtsRouter({
    providers: {
      elevenlabs: new ElevenLabsTtsProvider(async () =>
        createReadableResponse([new Uint8Array(64).fill(3), new Uint8Array(64).fill(5)])
      )
    }
  });
  mockTtsRouter.resolveCredentials = async () => ({ apiKey: 'el_vault_secret_12345', voiceId: 'female_voice_v1' });

  const voiceWs = attachVoiceWebSocketServer(server, {
    sttRouter: mockSttRouter,
    ttsRouter: mockTtsRouter
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const wsBaseUrl = `ws://127.0.0.1:${port}/v1/friday/voice/ws`;

  let userId;
  try {
    const u = await registerUser(baseUrl, `voice_43_${Date.now()}@stark.corp`, 'Voice 4.3 Tester');
    userId = u.user.id;

    // Store Deepgram & ElevenLabs keys in Secret Vault -> verify masked response & non-exposure
    const saveDg = await fetch(`${baseUrl}/auth/provider-keys`, {
      method: 'POST',
      headers: u.headers,
      body: JSON.stringify({ provider: 'deepgram', apiKey: 'dg_live_secret_987654321' })
    });
    assert.equal(saveDg.status, 201);
    const saveEl = await fetch(`${baseUrl}/auth/provider-keys`, {
      method: 'POST',
      headers: u.headers,
      body: JSON.stringify({ provider: 'elevenlabs', apiKey: 'el_live_secret_987654321' })
    });
    assert.equal(saveEl.status, 201);

    const capRes = await fetch(`${baseUrl}/friday/voice/capabilities`, { headers: u.headers });
    const capBodyText = await capRes.text();
    assert.ok(!capBodyText.includes('dg_live_secret') && !capBodyText.includes('el_live_secret'));
    const capJson = JSON.parse(capBodyText);
    assert.equal(capJson.data.capabilities.sttProviders.find((p) => p.id === 'deepgram').configured, true);

    const { ws, messages } = await connectWs({
      url: wsBaseUrl,
      headers: { Cookie: u.cookieHeader, Origin: 'http://127.0.0.1:5173' }
    });

    try {
      await waitForMessage(messages, (m) => m.type === 'session.ready');
      ws.send(JSON.stringify({ type: 'turn.start', turnId: 1, activationMode: 'ptt', languageMode: 'auto' }));
      await waitForMessage(messages, (m) => m.type === 'state.change' && m.state === 'LISTENING');

      // Wait briefly for mock upstream STT socket to initialize and stream audio
      await new Promise((r) => setTimeout(r, 30));
      ws.send(JSON.stringify({ type: 'audio.frame', turnId: 1, pcmBase64: Buffer.alloc(160, 9).toString('base64') }));

      dgSockets[0].emit('message', JSON.stringify({
        is_final: true,
        channel: { detected_language: 'hi', alternatives: [{ transcript: 'नमस्ते फ्राइडे', confidence: 0.96 }] }
      }));
      const sttEv = await waitForMessage(messages, (m) => m.type === 'stt.final');
      assert.equal(sttEv.language, 'hi');
      assert.equal(sttEv.text, 'नमस्ते फ्राइडे');

      // End turn requesting bilingual spoken synthesis through Sentence Chunker -> ElevenLabs Female TTS
      ws.send(JSON.stringify({
        type: 'turn.end',
        turnId: 1,
        speakText: 'Hello there, how can I help today? नमस्ते, मैं आपकी कैसे मदद कर सकती हूँ।'
      }));
      const ttsEnd = await waitForMessage(messages, (m) => m.type === 'tts.end' && m.turnId === 1);
      const ttsAudioFrames = messages.filter((m) => m.type === 'tts.audio' && m.turnId === 1);
      assert.ok(ttsAudioFrames.length >= 2);
      assert.equal(ttsAudioFrames[0].seq, 1);
      assert.equal(ttsAudioFrames[1].seq, 2);
      assert.equal(ttsEnd.totalChunks, ttsAudioFrames.length);
    } finally {
      ws.close();
    }
  } finally {
    await voiceWs.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    if (userId) {
      await prisma.providerKey.deleteMany({ where: { userId } });
      await prisma.userVoiceSetting.deleteMany({ where: { userId } });
      await prisma.auditLog.deleteMany({ where: { userId } });
      await prisma.session.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  }
});

test.after(async () => {
  await prisma.$disconnect();
});
