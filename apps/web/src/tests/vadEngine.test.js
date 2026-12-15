import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import {
  VOICE_VAD_BACKENDS,
  VadTurnDetector
} from '@friday-edith/voice-core';
import {
  EnergyFallbackVad,
  SileroVadRunner
} from '../features/friday/voice/sileroVadRunner.js';
import { LocalVadManager } from '../features/friday/voice/sileroVadClient.js';
import {
  WebAudioCaptureManager,
  buildAudioConstraints
} from '../features/friday/voice/webAudioCapture.js';
import { WebAudioPlaybackScheduler } from '../features/friday/voice/webAudioPlayback.js';
import { float32ToPcm16 } from '../features/friday/voice/audioUtils.js';
import { useVoiceStore } from '../stores/voiceStore.js';
import { useAuthStore } from '../stores/authStore.js';

const require = createRequire(import.meta.url);

function makeSpeechLikeFrame(samples = 512, sampleRate = 16000, offset = 0) {
  const f = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const t = (i + offset) / sampleRate;
    const f0 = 0.35 * Math.sin(2 * Math.PI * 185 * t);
    const f1 = 0.25 * Math.sin(2 * Math.PI * 540 * t);
    const f2 = 0.15 * Math.sin(2 * Math.PI * 1450 * t);
    const mod = 0.75 + 0.25 * Math.sin(2 * Math.PI * 4 * t);
    f[i] = (f0 + f1 + f2) * mod;
  }
  return f;
}

describe('Phase 4.4 Local Silero VAD, AEC, Continuous Loop & Barge-In Engine', () => {
  it('runs real Silero VAD v5 ONNX neural network inference locally on silence vs speech waveforms and releases cleanly', async () => {
    const vadModelPath = path.join(path.dirname(require.resolve('@ricky0123/vad-web')), 'silero_vad_v5.onnx');
    const ortDistDir = path.dirname(require.resolve('onnxruntime-web/wasm'));
    const modelBytes = fs.readFileSync(vadModelPath);

    const runner = await SileroVadRunner.create({
      modelBytes,
      wasmPaths: pathToFileURL(`${ortDistDir}/`).href,
      numThreads: 1
    });

    try {
      const silentPcm = new Uint8Array(new Int16Array(512).buffer);
      let silenceRes = null;
      for (let i = 0; i < 4; i += 1) {
        silenceRes = await runner.process(silentPcm);
      }
      assert.equal(silenceRes.backend, VOICE_VAD_BACKENDS.SILERO_ONNX);
      assert.ok(silenceRes.probability < 0.25, `Expected low prob on silence, got ${silenceRes.probability}`);

      const speechProbs = [];
      const inferenceTimes = [];
      for (let frameIdx = 0; frameIdx < 10; frameIdx += 1) {
        const speechFloat = makeSpeechLikeFrame(512, 16000, frameIdx * 512);
        const pcm16 = float32ToPcm16(speechFloat);
        const res = await runner.process(new Uint8Array(pcm16.buffer));
        speechProbs.push(res.probability);
        inferenceTimes.push(res.inferenceMs);
      }

      const maxSpeechProb = Math.max(...speechProbs);
      const avgInferenceMs = inferenceTimes.reduce((a, b) => a + b, 0) / inferenceTimes.length;
      assert.ok(maxSpeechProb > silenceRes.probability, `Silero speech prob (${maxSpeechProb}) must exceed silence (${silenceRes.probability})`);
      assert.ok(avgInferenceMs < 32, `Silero per-frame inference (${avgInferenceMs.toFixed(2)} ms) must remain real-time (< 32 ms/frame)`);

      console.info(
        `[PERF] Silero VAD v5 WASM real inference: silence=${silenceRes.probability.toFixed(4)}, `
        + `maxSpeech=${maxSpeechProb.toFixed(4)}, avgFrame=${avgInferenceMs.toFixed(2)}ms`
      );

      runner.reset();
    } finally {
      await runner.release();
    }

    await assert.rejects(() => runner.process(new Uint8Array(1024)));
  });

  it('discloses explicit energy fallback when Silero ONNX initialization fails, enforces bounded worker queue, and fails closed when fallback is disabled', async () => {
    // 1. Worker reports fatal init error with allowFallback=false -> rejects cleanly
    const strictVad = new LocalVadManager({
      allowFallback: false,
      createWorker: () => ({
        postMessage(msg) {
          if (msg.type === 'init') {
            queueMicrotask(() => this.onmessage?.({
              data: { type: 'error', fatal: true, message: 'WASM disabled by CSP' }
            }));
          }
        },
        terminate() {}
      })
    });
    await assert.rejects(() => strictVad.init(), /WASM disabled by CSP/);

    // 2. Worker crash with allowFallback=true -> switches explicitly to energy_fallback (never pretends Silero)
    const fallbackVad = new LocalVadManager({
      allowFallback: true,
      createWorker: () => ({
        postMessage(msg) {
          if (msg.type === 'init') {
            queueMicrotask(() => this.onerror?.({ message: 'Worker failed to load module' }));
          }
        },
        terminate() {}
      })
    });
    const meta = await fallbackVad.init();
    assert.equal(meta.backend, VOICE_VAD_BACKENDS.ENERGY_FALLBACK);
    assert.match(meta.fallbackReason, /energy fallback/i);

    const speechFloat = makeSpeechLikeFrame(512, 16000, 0);
    const speechRes = await fallbackVad.processFrame(new Uint8Array(float32ToPcm16(speechFloat).buffer));
    assert.equal(speechRes.backend, VOICE_VAD_BACKENDS.ENERGY_FALLBACK);
    assert.ok(speechRes.probability > 0.4);
    await fallbackVad.destroy();

    // 3. Bounded in-flight queue drops excess frames safely without throwing or growing memory
    let workerTerminated = false;
    const stalledVad = new LocalVadManager({
      maxInFlight: 2,
      createWorker: () => ({
        postMessage(msg) {
          if (msg.type === 'init') {
            queueMicrotask(() => this.onmessage?.({
              data: { type: 'ready', backend: VOICE_VAD_BACKENDS.SILERO_ONNX }
            }));
          }
        },
        terminate() { workerTerminated = true; }
      })
    });
    await stalledVad.init();
    const frame = new Uint8Array(1024);
    stalledVad.processFrame(frame);
    stalledVad.processFrame(frame);
    const overflow = await stalledVad.processFrame(frame);
    assert.equal(overflow, null);
    assert.equal(stalledVad.droppedFrames, 1);
    await stalledVad.destroy();
    assert.equal(workerTerminated, true);

    // 4. EnergyFallbackVad distinguishes speech vs pure silence
    const energy = new EnergyFallbackVad();
    const quietOut = await energy.process(new Float32Array(512));
    assert.equal(quietOut.probability, 0);
  });

  it('WebAudioCaptureManager inspects supported AEC/NS/AGC settings and detects mid-call microphone disconnect', async () => {
    const prevNav = globalThis.navigator;
    const prevAudioCtx = globalThis.AudioContext;
    const prevWorkletNode = globalThis.AudioWorkletNode;

    const { constraints } = buildAudioConstraints({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      supportedConstraints: { echoCancellation: true, noiseSuppression: false, autoGainControl: true }
    });
    assert.equal(constraints.echoCancellation, true);
    assert.equal(constraints.noiseSuppression, undefined);
    assert.equal(constraints.autoGainControl, false);

    let fakeTrack = null;
    let removedListener = false;
    let ctxClosed = false;
    let deviceLostTriggered = false;
    let statusSeen = null;

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getSupportedConstraints: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
          addEventListener: () => {},
          removeEventListener: () => { removedListener = true; },
          getUserMedia: async () => {
            fakeTrack = {
              readyState: 'live',
              getSettings: () => ({ echoCancellation: false, noiseSuppression: true, autoGainControl: true }),
              stop() { this.readyState = 'ended'; }
            };
            return {
              getAudioTracks: () => [fakeTrack],
              getTracks: () => [fakeTrack]
            };
          }
        }
      }
    });

    globalThis.AudioContext = class {
      constructor() {
        this.state = 'running';
        this.sampleRate = 16000;
        this.audioWorklet = { addModule: async () => {} };
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      async close() { ctxClosed = true; }
    };

    globalThis.AudioWorkletNode = class {
      constructor() { this.port = { onmessage: null }; }
      disconnect() {}
    };

    try {
      const cap = new WebAudioCaptureManager({
        onAudioProcessingStatus: (s) => { statusSeen = s; },
        onDeviceLost: () => { deviceLostTriggered = true; }
      });
      const ok = await cap.start({ echoCancellation: true });
      assert.equal(ok, true);
      // Actual track setting overrides optimistic request!
      assert.equal(statusSeen.echoCancellationActive, false);
      assert.equal(statusSeen.noiseSuppressionActive, true);

      // Simulate USB microphone unplugged mid-session
      fakeTrack.onended();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(deviceLostTriggered, true);
      assert.equal(cap.isCapturing, false);
      assert.equal(ctxClosed, true);
      assert.equal(removedListener, true);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      globalThis.AudioContext = prevAudioCtx;
      globalThis.AudioWorkletNode = prevWorkletNode;
    }
  });

  it('useVoiceStore executes multi-turn continuous conversation, <100ms local barge-in, stale-audio drop, repeated interruption, and full logout teardown', async () => {
    useVoiceStore.getState().resetVoiceStore();

    let mockWs = null;
    let captureStopCount = 0;
    let vadDestroyedCount = 0;
    let playbackStopCount = 0;
    let playbackDestroyedCount = 0;
    const sourcesCreated = [];
    const activeStoppedSources = [];

    const mockPlayback = new WebAudioPlaybackScheduler({
      onPlaybackStateChange: (playing) => {
        const cur = useVoiceStore.getState();
        useVoiceStore.setState({ isPlayingAudio: playing });
        if (
          !playing
          && cur.isContinuousModeActive
          && cur._serverTurnFinished
          && cur.voiceState !== 'INTERRUPTED'
          && cur.voiceState !== 'ERROR'
        ) {
          useVoiceStore.setState({ voiceState: 'LISTENING', isSpeechDetected: false });
        }
      }
    });
    mockPlayback.ensureContext = async () => ({
      currentTime: 0,
      sampleRate: 16000,
      destination: {},
      createBuffer: (ch, len, sr) => ({
        duration: len / sr,
        copyToChannel: () => {}
      }),
      createBufferSource: () => {
        const src = {
          buffer: null,
          onended: null,
          connect() {},
          start() { sourcesCreated.push(this); },
          stop() { activeStoppedSources.push(this); },
          disconnect() {}
        };
        return src;
      },
      close: async () => {}
    });
    mockPlayback.gainNode = {
      gain: { value: 1, cancelScheduledValues() {}, setTargetAtTime() {}, setValueAtTime() {} }
    };
    mockPlayback.audioContext = await mockPlayback.ensureContext();
    const origStop = mockPlayback.stop.bind(mockPlayback);
    mockPlayback.stop = () => {
      playbackStopCount += 1;
      return origStop();
    };
    const origDestroy = mockPlayback.destroy.bind(mockPlayback);
    mockPlayback.destroy = async () => {
      playbackDestroyedCount += 1;
      return origDestroy();
    };

    const mockCapture = {
      isCapturing: false,
      getAudioProcessingStatus: () => ({
        echoCancellationSupported: true,
        echoCancellationActive: true,
        noiseSuppressionActive: true,
        autoGainControlActive: true
      }),
      async start() { this.isCapturing = true; return true; },
      async stop() { this.isCapturing = false; captureStopCount += 1; }
    };

    // Synthetic local VAD runner whose probability we steer deterministically per step
    let currentTestProb = 0.02;
    let currentTestRms = 0.01;
    const fakeRunner = {
      backend: VOICE_VAD_BACKENDS.SILERO_ONNX,
      reset() {},
      async release() { vadDestroyedCount += 1; },
      async process() {
        return {
          probability: currentTestProb,
          rms: currentTestRms,
          inferenceMs: 0.4,
          backend: VOICE_VAD_BACKENDS.SILERO_ONNX
        };
      }
    };
    const vadManager = new LocalVadManager({ directRunner: fakeRunner });
    const detector = new VadTurnDetector({
      silenceThresholdMs: 256, // 8 frames @ 32ms
      minSpeechMs: 64,         // 2 frames @ 32ms
      preSpeechBufferMs: 64,
      postSpeechBufferMs: 32,
      interruptionMinFrames: 2,
      frameDurationMs: 32
    });

    const ok = await useVoiceStore.getState().startContinuousVoice({
      conversationId: 'conv-continuous-1',
      captureManager: mockCapture,
      playbackScheduler: mockPlayback,
      vadManager,
      turnDetector: detector,
      createSocket: () => {
        mockWs = {
          readyState: 1,
          sent: [],
          listeners: {},
          addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
          emit(ev, payload) { (this.listeners[ev] || []).forEach((fn) => fn(payload)); },
          send(raw) { this.sent.push(JSON.parse(raw)); },
          close() { this.readyState = 3; }
        };
        return mockWs;
      }
    });
    assert.equal(ok, true);
    mockWs.emit('message', {
      data: JSON.stringify({
        type: 'session.ready',
        sessionId: 'vs-cont-1',
        settings: { languageMode: 'auto', silenceThresholdMs: 256, minSpeechMs: 64 }
      })
    });
    assert.equal(useVoiceStore.getState().isContinuousModeActive, true);
    assert.equal(useVoiceStore.getState().voiceState, 'LISTENING');

    const dummyFrame = new Uint8Array(1024);

    // Zero audio sent during initial silence
    await vadManager.processFrame(dummyFrame);
    await vadManager.processFrame(dummyFrame);
    assert.equal(mockWs.sent.filter((m) => m.type === 'audio.frame').length, 0);

    // TURN 1: User speaks -> pre-speech flushed -> silence ends turn -> server speaks -> returns automatically to LISTENING
    currentTestProb = 0.92;
    currentTestRms = 0.15;
    await vadManager.processFrame(dummyFrame);
    await vadManager.processFrame(dummyFrame);
    assert.equal(useVoiceStore.getState().activeTurnId, 1);
    assert.equal(useVoiceStore.getState().isSpeechDetected, true);

    currentTestProb = 0.02;
    currentTestRms = 0.01;
    for (let i = 0; i < 8; i += 1) await vadManager.processFrame(dummyFrame);
    assert.equal(useVoiceStore.getState().isSpeechDetected, false);
    assert.ok(mockWs.sent.some((m) => m.type === 'turn.end' && m.turnId === 1));

    mockWs.emit('message', { data: JSON.stringify({ type: 'state.change', turnId: 1, state: 'SPEAKING' }) });
    const sampleTtsB64 = Buffer.from(float32ToPcm16(makeSpeechLikeFrame(160, 16000)).buffer).toString('base64');
    mockWs.emit('message', { data: JSON.stringify({ type: 'tts.audio', turnId: 1, seq: 1, audioBase64: sampleTtsB64 }) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(useVoiceStore.getState().isPlayingAudio, true);
    assert.equal(useVoiceStore.getState().voiceState, 'SPEAKING');

    mockWs.emit('message', { data: JSON.stringify({ type: 'tts.end', turnId: 1, totalChunks: 1 }) });
    mockWs.emit('message', { data: JSON.stringify({ type: 'state.change', turnId: 1, state: 'IDLE' }) });
    // Even after server signals IDLE, browser stays SPEAKING until active audio buffer finishes!
    assert.equal(useVoiceStore.getState().voiceState, 'SPEAKING');

    // Simulate speaker buffer finishing naturally -> automatically returns to LISTENING for Turn 2
    sourcesCreated[0].onended();
    assert.equal(useVoiceStore.getState().isPlayingAudio, false);
    assert.equal(useVoiceStore.getState().voiceState, 'LISTENING');

    // TURN 2 + BARGE-IN: User speaks -> Friday starts playing TTS -> User interrupts mid-playback!
    currentTestProb = 0.91;
    await vadManager.processFrame(dummyFrame);
    await vadManager.processFrame(dummyFrame);
    assert.equal(useVoiceStore.getState().activeTurnId, 2);

    currentTestProb = 0.02;
    for (let i = 0; i < 8; i += 1) await vadManager.processFrame(dummyFrame);
    mockWs.emit('message', { data: JSON.stringify({ type: 'state.change', turnId: 2, state: 'SPEAKING' }) });
    mockWs.emit('message', { data: JSON.stringify({ type: 'tts.audio', turnId: 2, seq: 1, audioBase64: sampleTtsB64 }) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(useVoiceStore.getState().voiceState, 'SPEAKING');

    // User speaks over Friday (barge-in)!
    currentTestProb = 0.93;
    currentTestRms = 0.22;
    await vadManager.processFrame(dummyFrame);
    await vadManager.processFrame(dummyFrame);

    // Local playback stopped immediately (< 100 ms), Turn 2 interrupted, Turn 3 active LISTENING!
    assert.ok(activeStoppedSources.length >= 1);
    assert.ok(useVoiceStore.getState().lastInterruptLatencyMs < 100);
    assert.equal(useVoiceStore.getState().activeTurnId, 3);
    assert.equal(useVoiceStore.getState().voiceState, 'LISTENING');
    assert.ok(mockWs.sent.some((m) => m.type === 'turn.interrupt' && m.turnId === 2));
    assert.ok(mockWs.sent.some((m) => m.type === 'turn.start' && m.turnId === 3));

    console.info(`[PERF] Measured local barge-in stop latency: ${useVoiceStore.getState().lastInterruptLatencyMs} ms`);

    // Late stale TTS audio from interrupted Turn 2 must be dropped cleanly
    const countBeforeStale = sourcesCreated.length;
    mockWs.emit('message', { data: JSON.stringify({ type: 'tts.audio', turnId: 2, seq: 2, audioBase64: sampleTtsB64 }) });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sourcesCreated.length, countBeforeStale);

    // Repeated barge-in during Turn 3 generation/playback transitions cleanly to Turn 4
    currentTestProb = 0.02;
    for (let i = 0; i < 8; i += 1) await vadManager.processFrame(dummyFrame);
    mockWs.emit('message', { data: JSON.stringify({ type: 'state.change', turnId: 3, state: 'SPEAKING' }) });
    mockWs.emit('message', { data: JSON.stringify({ type: 'tts.audio', turnId: 3, seq: 1, audioBase64: sampleTtsB64 }) });
    await new Promise((r) => setTimeout(r, 15));

    currentTestProb = 0.94;
    await vadManager.processFrame(dummyFrame);
    await vadManager.processFrame(dummyFrame);
    assert.equal(useVoiceStore.getState().activeTurnId, 4);
    assert.ok(playbackStopCount >= 2);

    // Manual Stop cleans up capture, VAD, playback, and returns to IDLE
    await useVoiceStore.getState().stopContinuousVoice();
    assert.equal(useVoiceStore.getState().isContinuousModeActive, false);
    assert.equal(useVoiceStore.getState().voiceState, 'IDLE');
    assert.ok(captureStopCount >= 1);
    assert.ok(vadDestroyedCount >= 1);

    // Logout teardown resets store cleanly
    await useAuthStore.getState().logout();
    assert.equal(useVoiceStore.getState().isConnected, false);
    assert.ok(playbackDestroyedCount >= 1);
  });
});
