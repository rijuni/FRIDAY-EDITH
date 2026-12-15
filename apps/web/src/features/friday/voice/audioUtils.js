/**
 * Pure binary & PCM audio conversion utilities shared by capture, playback, and unit tests.
 */

export function downsampleFloat32(float32Samples, inputRate, targetRate = 16000) {
  if (!float32Samples || float32Samples.length === 0) return new Float32Array(0);
  if (!inputRate || inputRate <= targetRate) return float32Samples;

  const ratio = inputRate / targetRate;
  const outputLen = Math.max(1, Math.floor(float32Samples.length / ratio));
  const result = new Float32Array(outputLen);
  for (let i = 0; i < outputLen; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32Samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += float32Samples[j];
      count += 1;
    }
    result[i] = count > 0 ? sum / count : float32Samples[start];
  }
  return result;
}

export function float32ToPcm16(float32Samples) {
  const out = new Int16Array(float32Samples.length);
  for (let i = 0; i < float32Samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, float32Samples[i]));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

export function pcm16BytesToFloat32(uint8Bytes) {
  const byteLen = uint8Bytes.byteLength - (uint8Bytes.byteLength % 2);
  const sampleCount = byteLen / 2;
  const out = new Float32Array(sampleCount);
  const view = new DataView(uint8Bytes.buffer, uint8Bytes.byteOffset, byteLen);
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

export function uint8ArrayToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
