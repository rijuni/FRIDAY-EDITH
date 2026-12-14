import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { app } from '../app.js';
import { prisma } from '../repositories/prisma.js';
import { attachVoiceWebSocketServer } from '../modules/voice/voiceSessionManager.js';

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
        ttsProvider: 'elevenlabs'
      })
    });
    assert.equal(patchRes.status, 200);
    const updatedSettings = (await patchRes.json()).data.settings;
    assert.equal(updatedSettings.languageMode, 'hi');
    assert.equal(updatedSettings.speakingSpeed, 1.15);
    assert.equal(updatedSettings.wakeWordEnabled, true);

    // 2. Capabilities report without leaking secret values
    const capRes = await fetch(`${baseUrl}/friday/voice/capabilities`, { headers: userA.headers });
    assert.equal(capRes.status, 200);
    const capText = await capRes.text();
    assert.ok(!capText.includes('AIza') && !capText.includes('sk-'));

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
      await new Promise((r) => setTimeout(r, 450));

      assert.equal(abortTriggered, true);
      assert.equal(messages.some((m) => m.type === 'assistant.text' && m.turnId === 1), false);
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

test.after(async () => {
  await prisma.$disconnect();
});
