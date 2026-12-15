import { VOICE_VAD_BACKENDS } from '@friday-edith/voice-core';
import { EnergyFallbackVad, pcmBytesToNormalizedFloat32 } from './sileroVadRunner.js';

/**
 * Coordinates local Silero VAD inference off the UI thread (Web Worker when available,
 * injected runner for headless tests, or explicit energy fallback when Silero WASM
 * fails to initialize). Enforces bounded in-flight frame limits and full cleanup.
 */
export class LocalVadManager {
  constructor({
    modelUrl = '/vad/silero_vad_v5.onnx',
    wasmPaths = '/vad/',
    allowFallback = true,
    maxInFlight = 4,
    initTimeoutMs = 15000,
    createWorker = null,
    directRunner = null,
    onReady = () => {},
    onResult = () => {},
    onError = () => {}
  } = {}) {
    this.modelUrl = modelUrl;
    this.wasmPaths = wasmPaths;
    this.allowFallback = allowFallback;
    this.maxInFlight = maxInFlight;
    this.initTimeoutMs = initTimeoutMs;
    this.createWorker = createWorker;
    this.directRunner = directRunner;

    this.onReady = onReady;
    this.onResult = onResult;
    this.onError = onError;

    this.worker = null;
    this.ready = false;
    this.backend = null;
    this.fallbackReason = null;
    this.destroyed = false;

    this.frameCounter = 0;
    this.pendingFrames = new Map();
    this.droppedFrames = 0;
  }

  async init() {
    this.destroyed = false;
    this.ready = false;
    this.fallbackReason = null;

    // Headless / injected runner path (used in tests or workerless environments)
    if (this.directRunner) {
      this.backend = this.directRunner.backend || VOICE_VAD_BACKENDS.SILERO_ONNX;
      this.ready = true;
      const meta = { backend: this.backend, fallbackReason: null };
      this.onReady(meta);
      return meta;
    }

    const canUseWorker = typeof this.createWorker === 'function' || typeof globalThis.Worker === 'function';
    if (!canUseWorker) {
      if (!this.allowFallback) {
        const err = new Error('Web Workers are unavailable for local Silero VAD.');
        this.onError(err);
        throw err;
      }
      this.directRunner = new EnergyFallbackVad();
      this.backend = VOICE_VAD_BACKENDS.ENERGY_FALLBACK;
      this.fallbackReason = 'Web Worker runtime unavailable; using local energy fallback.';
      this.ready = true;
      const meta = { backend: this.backend, fallbackReason: this.fallbackReason };
      this.onReady(meta);
      return meta;
    }

    const worker = typeof this.createWorker === 'function'
      ? this.createWorker()
      : new globalThis.Worker(new URL('./sileroVad.worker.js', import.meta.url), { type: 'module' });
    this.worker = worker;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        const err = new Error('Timed out initializing local Silero VAD worker.');
        this.onError(err);
        reject(err);
      }, this.initTimeoutMs);

      const finishReady = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        this.ready = true;
        this.backend = msg.backend;
        this.fallbackReason = msg.fallbackReason || null;
        const meta = { backend: this.backend, fallbackReason: this.fallbackReason };
        this.onReady(meta);
        resolve(meta);
      };

      const failInit = (message) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        const err = new Error(message || 'Local VAD worker initialization failed.');
        this.onError(err);
        reject(err);
      };

      const handleWorkerMessage = (ev) => {
        const msg = ev?.data;
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'ready') {
          finishReady(msg);
          return;
        }

        if (msg.type === 'result') {
          const pending = this.pendingFrames.get(msg.frameId);
          this.pendingFrames.delete(msg.frameId);
          const payload = {
            frameId: msg.frameId,
            frame: pending?.rawBytes || null,
            probability: msg.probability,
            rms: msg.rms,
            inferenceMs: msg.inferenceMs,
            backend: msg.backend
          };
          this.onResult(payload);
          pending?.resolve?.(payload);
          return;
        }

        if (msg.type === 'error') {
          if (!settled && msg.fatal) {
            failInit(msg.message);
            return;
          }
          const pending = msg.frameId !== undefined ? this.pendingFrames.get(msg.frameId) : null;
          if (msg.frameId !== undefined) this.pendingFrames.delete(msg.frameId);
          const err = new Error(msg.message || 'Local VAD inference error.');
          this.onError(err);
          pending?.reject?.(err);
        }
      };

      const handleWorkerError = (ev) => {
        const err = new Error(ev?.message || 'Silero VAD worker crashed unexpectedly.');
        if (!settled) {
          if (this.allowFallback) {
            this.worker = null;
            this.directRunner = new EnergyFallbackVad();
            this.backend = VOICE_VAD_BACKENDS.ENERGY_FALLBACK;
            this.fallbackReason = `${err.message} Running local energy fallback.`;
            this.ready = true;
            settled = true;
            clearTimeout(timeoutId);
            const meta = { backend: this.backend, fallbackReason: this.fallbackReason };
            this.onReady(meta);
            resolve(meta);
            return;
          }
          failInit(err.message);
          return;
        }
        for (const entry of this.pendingFrames.values()) {
          entry.reject?.(err);
        }
        this.pendingFrames.clear();
        this.onError(err);
      };

      if (typeof worker.addEventListener === 'function') {
        worker.addEventListener('message', handleWorkerMessage);
        worker.addEventListener('error', handleWorkerError);
      } else {
        worker.onmessage = handleWorkerMessage;
        worker.onerror = handleWorkerError;
      }

      worker.postMessage({
        type: 'init',
        modelUrl: this.modelUrl,
        wasmPaths: this.wasmPaths,
        allowFallback: this.allowFallback
      });
    });
  }

  /**
   * Sends a PCM16 Int16 frame (Uint8Array) to local VAD inference without blocking UI.
   * Rejects oldest overflow only if worker queue exceeds maxInFlight to bound memory.
   */
  async processFrame(pcmBytes) {
    if (this.destroyed || !this.ready) return null;

    if (this.directRunner && !this.worker) {
      this.frameCounter += 1;
      const frameId = this.frameCounter;
      const input = this.directRunner.backend === VOICE_VAD_BACKENDS.ENERGY_FALLBACK
        ? pcmBytesToNormalizedFloat32(pcmBytes)
        : pcmBytes;
      const res = await this.directRunner.process(input);
      if (this.destroyed) return null;
      const payload = {
        frameId,
        frame: pcmBytes,
        probability: res.probability,
        rms: res.rms,
        inferenceMs: res.inferenceMs,
        backend: res.backend
      };
      this.onResult(payload);
      return payload;
    }

    if (!this.worker) return null;

    if (this.pendingFrames.size >= this.maxInFlight) {
      this.droppedFrames += 1;
      return null;
    }

    this.frameCounter += 1;
    const frameId = this.frameCounter;

    // Own a small copy so the transferable ArrayBuffer can transfer to worker cleanly
    const rawCopy = new Uint8Array(pcmBytes.byteLength);
    rawCopy.set(pcmBytes);
    const workerBuf = rawCopy.buffer.slice(0);

    return new Promise((resolve, reject) => {
      this.pendingFrames.set(frameId, { rawBytes: rawCopy, resolve, reject });
      this.worker.postMessage(
        {
          type: 'process',
          frameId,
          pcmBuffer: workerBuf
        },
        [workerBuf]
      );
    });
  }

  reset() {
    if (this.worker) {
      try { this.worker.postMessage({ type: 'reset' }); } catch { /* ignore */ }
    }
    this.directRunner?.reset?.();
  }

  async destroy() {
    this.destroyed = true;
    this.ready = false;
    for (const entry of this.pendingFrames.values()) {
      entry.resolve?.(null);
    }
    this.pendingFrames.clear();

    if (this.worker) {
      try { this.worker.postMessage({ type: 'destroy' }); } catch { /* ignore */ }
      try { this.worker.terminate?.(); } catch { /* ignore */ }
      this.worker = null;
    }
    if (this.directRunner) {
      try { await this.directRunner.release?.(); } catch { /* ignore */ }
      this.directRunner = null;
    }
  }
}
