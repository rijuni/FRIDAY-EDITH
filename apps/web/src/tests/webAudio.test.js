import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  base64ToUint8Array,
  downsampleFloat32,
  float32ToPcm16,
  pcm16BytesToFloat32,
  uint8ArrayToBase64
} from '../features/friday/voice/audioUtils.js';
import { WebAudioCaptureManager } from '../features/friday/voice/webAudioCapture.js';
import { WebAudioPlaybackScheduler } from '../features/friday/voice/webAudioPlayback.js';

describe('Web Audio Capture & Ordered Playback Pipeline', () => {
  it('audioUtils converts float32 to bounded Int16 PCM base64 and back accurately', () => {
    const highRate = new Float32Array(480);
    for (let i = 0; i < highRate.length; i += 1) highRate[i] = Math.sin(i / 20) * 0.5;
    const down = downsampleFloat32(highRate, 48000, 16000);
    assert.equal(down.length, 160);

    const pcm = float32ToPcm16(down);
    const bytes = new Uint8Array(pcm.buffer);
    const b64 = uint8ArrayToBase64(bytes);
    const restored = pcm16BytesToFloat32(base64ToUint8Array(b64));
    assert.equal(restored.length, 160);
    assert.ok(Math.abs(restored[10] - down[10]) < 0.001);
  });

  it('WebAudioCaptureManager captures PCM frames via AudioWorklet and cleans up tracks/context on stop', async () => {
    const prevNav = globalThis.navigator;
    const prevAudioCtx = globalThis.AudioContext;
    const prevWorkletNode = globalThis.AudioWorkletNode;

    let trackStopped = false;
    let ctxClosed = false;
    let workletMsgHandler = null;
    const capturedFrames = [];

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => ({
            getTracks: () => [{ stop: () => { trackStopped = true; } }]
          })
        }
      }
    });

    globalThis.AudioContext = class MockAudioContext {
      constructor() {
        this.state = 'suspended';
        this.sampleRate = 16000;
        this.audioWorklet = { addModule: async () => {} };
      }
      async resume() { this.state = 'running'; }
      createMediaStreamSource() { return { connect: () => {}, disconnect: () => {} }; }
      async close() { ctxClosed = true; }
    };

    globalThis.AudioWorkletNode = class MockWorkletNode {
      constructor() {
        this.port = {
          set onmessage(fn) { workletMsgHandler = fn; },
          get onmessage() { return workletMsgHandler; }
        };
      }
      disconnect() {}
    };

    try {
      const cap = new WebAudioCaptureManager({
        onFrame: (b64) => capturedFrames.push(b64)
      });
      const ok = await cap.start();
      assert.equal(ok, true);
      assert.equal(cap.isCapturing, true);

      const sample = new Int16Array([100, -100, 200, -200]);
      workletMsgHandler({ data: sample.buffer });
      assert.equal(capturedFrames.length, 1);

      await cap.stop();
      assert.equal(cap.isCapturing, false);
      assert.equal(trackStopped, true);
      assert.equal(ctxClosed, true);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      globalThis.AudioContext = prevAudioCtx;
      globalThis.AudioWorkletNode = prevWorkletNode;
    }
  });

  it('WebAudioCaptureManager maps permission denial cleanly without leaking resources', async () => {
    const prevNav = globalThis.navigator;
    const prevAudioCtx = globalThis.AudioContext;
    const errors = [];

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: async () => {
            const err = new Error('Denied');
            err.name = 'NotAllowedError';
            throw err;
          }
        }
      }
    });
    globalThis.AudioContext = class MockCtx {};

    try {
      const cap = new WebAudioCaptureManager({ onError: (e) => errors.push(e.message) });
      const ok = await cap.start();
      assert.equal(ok, false);
      assert.match(errors[0], /Microphone permission was denied/);
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav });
      globalThis.AudioContext = prevAudioCtx;
    }
  });

  it('WebAudioPlaybackScheduler reorders out-of-order seq chunks, rejects stale turns, and stops cleanly on interrupt', async () => {
    const prevAudioCtx = globalThis.AudioContext;
    const scheduledSources = [];
    let ctxClosed = false;

    globalThis.AudioContext = class MockPlayCtx {
      constructor() {
        this.currentTime = 0;
        this.state = 'running';
        this.destination = {};
      }
      createGain() {
        return {
          gain: { value: 1, cancelScheduledValues: () => {}, setTargetAtTime: () => {}, setValueAtTime: () => {} },
          connect: () => {}
        };
      }
      createBuffer(channels, length) {
        const data = new Float32Array(length);
        return {
          duration: length / 16000,
          copyToChannel: (src) => data.set(src),
          data
        };
      }
      createBufferSource() {
        const src = {
          buffer: null,
          startedAt: null,
          stopped: false,
          onended: null,
          connect: () => {},
          disconnect: () => {},
          start: (when) => { src.startedAt = when; scheduledSources.push(src); },
          stop: () => { src.stopped = true; }
        };
        return src;
      }
      async close() { ctxClosed = true; }
    };

    try {
      const playingStates = [];
      const scheduler = new WebAudioPlaybackScheduler({
        onPlaybackStateChange: (st) => playingStates.push(st)
      });

      const makePcmChunk = (val) => {
        const arr = new Int16Array([val, val]);
        return uint8ArrayToBase64(new Uint8Array(arr.buffer));
      };

      scheduler.beginTurn(5);
      // Out-of-order seq=2 arrives before seq=1 -> must buffer until seq=1 arrives
      await scheduler.enqueueChunk({ turnId: 5, seq: 2, audioBase64: makePcmChunk(2000), sampleRate: 16000 });
      assert.equal(scheduledSources.length, 0);

      await scheduler.enqueueChunk({ turnId: 5, seq: 1, audioBase64: makePcmChunk(1000), sampleRate: 16000 });
      assert.equal(scheduledSources.length, 2);
      assert.ok(scheduledSources[0].buffer.data[0] < scheduledSources[1].buffer.data[0]);

      // Interrupt stops active sources and rejects stale turn chunks
      scheduler.stop();
      assert.equal(scheduledSources[0].stopped, true);
      assert.equal(scheduledSources[1].stopped, true);
      const staleAccepted = await scheduler.enqueueChunk({ turnId: 5, seq: 3, audioBase64: makePcmChunk(3000) });
      assert.equal(staleAccepted, false);

      await scheduler.destroy();
      assert.equal(ctxClosed, true);
      assert.equal(playingStates[0], true);
      assert.equal(playingStates[playingStates.length - 1], false);
    } finally {
      globalThis.AudioContext = prevAudioCtx;
    }
  });
});
