import { VOICE_VAD_BACKENDS } from '@friday-edith/voice-core';
import {
  EnergyFallbackVad,
  SileroVadRunner,
  pcmBytesToNormalizedFloat32
} from './sileroVadRunner.js';

let detector = null;
let backend = null;

self.onmessage = async (event) => {
  const msg = event?.data;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'init') {
    const allowFallback = msg.allowFallback !== false;
    try {
      detector = await SileroVadRunner.create({
        modelUrl: msg.modelUrl || '/vad/silero_vad_v5.onnx',
        wasmPaths: msg.wasmPaths || '/vad/',
        numThreads: 1
      });
      backend = VOICE_VAD_BACKENDS.SILERO_ONNX;
      self.postMessage({ type: 'ready', backend });
    } catch (err) {
      if (allowFallback) {
        detector = new EnergyFallbackVad();
        backend = VOICE_VAD_BACKENDS.ENERGY_FALLBACK;
        self.postMessage({
          type: 'ready',
          backend,
          fallbackReason: err?.message || 'Silero VAD WASM failed to initialize; running local energy fallback.'
        });
      } else {
        self.postMessage({
          type: 'error',
          fatal: true,
          message: err?.message || 'Failed to initialize Silero VAD model.'
        });
      }
    }
    return;
  }

  if (msg.type === 'process') {
    if (!detector) {
      self.postMessage({
        type: 'error',
        fatal: false,
        frameId: msg.frameId,
        message: 'VAD engine is not initialized.'
      });
      return;
    }
    try {
      const result = backend === VOICE_VAD_BACKENDS.ENERGY_FALLBACK
        ? await detector.process(pcmBytesToNormalizedFloat32(msg.pcmBuffer))
        : await detector.process(msg.pcmBuffer);
      self.postMessage({
        type: 'result',
        frameId: msg.frameId,
        probability: result.probability,
        rms: result.rms,
        inferenceMs: result.inferenceMs,
        backend: result.backend
      });
    } catch (err) {
      self.postMessage({
        type: 'error',
        fatal: false,
        frameId: msg.frameId,
        message: err?.message || 'VAD frame inference failed.'
      });
    }
    return;
  }

  if (msg.type === 'reset') {
    detector?.reset?.();
    return;
  }

  if (msg.type === 'destroy') {
    try {
      await detector?.release?.();
    } catch {
      // ignore cleanup errors
    }
    detector = null;
    backend = null;
    self.postMessage({ type: 'destroyed' });
  }
};
