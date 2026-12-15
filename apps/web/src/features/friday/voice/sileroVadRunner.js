import { VOICE_VAD_BACKENDS } from '@friday-edith/voice-core';

const SILERO_FRAME_SAMPLES = 512;
const SILERO_CONTEXT_SAMPLES = 64;
const SILERO_STATE_DIMS = [2, 1, 128];

export function computeRmsAndZcr(floatSamples) {
  if (!floatSamples || floatSamples.length === 0) {
    return { rms: 0, zcr: 0 };
  }
  let sumSq = 0;
  let crossings = 0;
  for (let i = 0; i < floatSamples.length; i += 1) {
    const s = floatSamples[i];
    sumSq += s * s;
    if (i > 0 && ((floatSamples[i - 1] >= 0 && s < 0) || (floatSamples[i - 1] < 0 && s >= 0))) {
      crossings += 1;
    }
  }
  return {
    rms: Math.sqrt(sumSq / floatSamples.length),
    zcr: crossings / floatSamples.length
  };
}

export function pcmBytesToNormalizedFloat32(pcmInput) {
  if (pcmInput instanceof Float32Array) {
    return pcmInput;
  }
  let bytes;
  if (pcmInput instanceof ArrayBuffer) {
    bytes = new Uint8Array(pcmInput);
  } else if (ArrayBuffer.isView(pcmInput)) {
    bytes = new Uint8Array(pcmInput.buffer, pcmInput.byteOffset, pcmInput.byteLength);
  } else {
    throw new Error('VAD audio frame must be an ArrayBuffer, TypedArray, or Float32Array.');
  }
  const usable = bytes.byteLength - (bytes.byteLength % 2);
  const count = usable / 2;
  const out = new Float32Array(count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, usable);
  for (let i = 0; i < count; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/**
 * Explicit non-Silero RMS/ZCR fallback detector used ONLY when WebAssembly/ONNX
 * fails to initialize. Never presents itself as Silero VAD.
 */
export class EnergyFallbackVad {
  constructor({ noiseFloor = 0.012 } = {}) {
    this.backend = VOICE_VAD_BACKENDS.ENERGY_FALLBACK;
    this.noiseFloor = noiseFloor;
  }

  reset() {
    this.noiseFloor = 0.012;
  }

  async process(floatSamples) {
    const t0 = performance.now();
    const { rms, zcr } = computeRmsAndZcr(floatSamples);

    // Slowly adapt baseline floor during quiet intervals while ignoring speech bursts
    if (rms < this.noiseFloor * 1.4) {
      this.noiseFloor = this.noiseFloor * 0.96 + Math.max(0.005, rms) * 0.04;
    }

    const snrRatio = rms / Math.max(0.005, this.noiseFloor);
    // Human voiced speech typically shows bounded ZCR (~0.02..0.28) unlike white/hiss noise
    const zcrSpeechFactor = zcr >= 0.01 && zcr <= 0.35 ? 1.0 : 0.45;
    const rawScore = Math.max(0, Math.min(1, ((snrRatio - 1.3) / 3.2) * zcrSpeechFactor));

    return {
      probability: Number(rawScore.toFixed(4)),
      rms,
      inferenceMs: performance.now() - t0,
      backend: this.backend
    };
  }

  async release() {}
}

/**
 * Runs real Silero VAD v5 ONNX neural network inference via onnxruntime-web WASM.
 * Maintains the 64-sample context tail and [2, 1, 128] LSTM hidden state across
 * 512-sample (32 ms @ 16 kHz) audio frames.
 */
export class SileroVadRunner {
  constructor({
    ort = null,
    session = null,
    sampleRate = 16000
  } = {}) {
    this.backend = VOICE_VAD_BACKENDS.SILERO_ONNX;
    this.ort = ort;
    this.session = session;
    this.sampleRate = sampleRate;
    this._srTensor = null;
    this._stateTensor = null;
    this._context = new Float32Array(SILERO_CONTEXT_SAMPLES);
    this._released = false;
  }

  static async create({
    modelUrl = '/vad/silero_vad_v5.onnx',
    wasmPaths = '/vad/',
    modelBytes = null,
    ortModule = null,
    numThreads = 1
  } = {}) {
    const ort = ortModule || (await import('onnxruntime-web/wasm'));
    if (ort?.env?.wasm) {
      ort.env.wasm.wasmPaths = wasmPaths;
      ort.env.wasm.numThreads = numThreads;
    }

    let bytes = modelBytes;
    if (!bytes) {
      const response = await fetch(modelUrl);
      if (!response.ok) {
        throw new Error(`Unable to fetch Silero VAD model from ${modelUrl} (HTTP ${response.status})`);
      }
      bytes = await response.arrayBuffer();
    }

    const session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm']
    });

    const runner = new SileroVadRunner({ ort, session });
    runner._initTensors();
    return runner;
  }

  _initTensors() {
    this._srTensor = new this.ort.Tensor('int64', BigInt64Array.from([BigInt(this.sampleRate)]));
    this._stateTensor = new this.ort.Tensor('float32', new Float32Array(2 * 128), SILERO_STATE_DIMS);
    this._context = new Float32Array(SILERO_CONTEXT_SAMPLES);
  }

  reset() {
    if (!this.ort || this._released) return;
    try { this._stateTensor?.dispose?.(); } catch { /* ignore */ }
    this._stateTensor = new this.ort.Tensor('float32', new Float32Array(2 * 128), SILERO_STATE_DIMS);
    this._context = new Float32Array(SILERO_CONTEXT_SAMPLES);
  }

  async _runSingle512(frame512) {
    const combined = new Float32Array(SILERO_CONTEXT_SAMPLES + SILERO_FRAME_SAMPLES);
    combined.set(this._context, 0);
    combined.set(frame512, SILERO_CONTEXT_SAMPLES);
    this._context = frame512.slice(-SILERO_CONTEXT_SAMPLES);

    const inputTensor = new this.ort.Tensor('float32', combined, [1, combined.length]);
    const out = await this.session.run({
      input: inputTensor,
      state: this._stateTensor,
      sr: this._srTensor
    });
    try { inputTensor.dispose?.(); } catch { /* ignore */ }

    if (!out?.stateN || !out?.output?.data) {
      throw new Error('Silero VAD model returned malformed output tensors.');
    }
    try { this._stateTensor?.dispose?.(); } catch { /* ignore */ }
    this._stateTensor = out.stateN;
    return Number(out.output.data[0]);
  }

  async process(pcmInput) {
    if (this._released || !this.session) {
      throw new Error('Silero VAD session is not initialized or already released.');
    }
    const t0 = performance.now();
    const floats = pcmBytesToNormalizedFloat32(pcmInput);
    const { rms } = computeRmsAndZcr(floats);

    let maxProb = 0;
    if (floats.length === SILERO_FRAME_SAMPLES) {
      maxProb = await this._runSingle512(floats);
    } else if (floats.length < SILERO_FRAME_SAMPLES) {
      const padded = new Float32Array(SILERO_FRAME_SAMPLES);
      padded.set(floats, 0);
      maxProb = await this._runSingle512(padded);
    } else {
      for (let off = 0; off < floats.length; off += SILERO_FRAME_SAMPLES) {
        const end = Math.min(floats.length, off + SILERO_FRAME_SAMPLES);
        let slice = floats.subarray(off, end);
        if (slice.length < SILERO_FRAME_SAMPLES) {
          const padded = new Float32Array(SILERO_FRAME_SAMPLES);
          padded.set(slice, 0);
          slice = padded;
        }
        const p = await this._runSingle512(slice);
        if (p > maxProb) maxProb = p;
      }
    }

    return {
      probability: maxProb,
      rms,
      inferenceMs: performance.now() - t0,
      backend: this.backend
    };
  }

  async release() {
    if (this._released) return;
    this._released = true;
    try { this._stateTensor?.dispose?.(); } catch { /* ignore */ }
    try { this._srTensor?.dispose?.(); } catch { /* ignore */ }
    try { await this.session?.release?.(); } catch { /* ignore */ }
    this._stateTensor = null;
    this._srTensor = null;
    this.session = null;
  }
}
