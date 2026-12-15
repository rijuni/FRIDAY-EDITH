import { VoiceTurnTracker } from '@friday-edith/voice-core';
import { base64ToUint8Array, pcm16BytesToFloat32 } from './audioUtils.js';

/**
 * Ordered Web Audio streaming TTS scheduler with per-turn sequencing, immediate smooth
 * GainNode interruption fade-out, and zero-overlap gapless buffer chaining.
 */
export class WebAudioPlaybackScheduler {
  constructor({ onPlaybackStateChange = () => {}, onError = () => {} } = {}) {
    this.onPlaybackStateChange = onPlaybackStateChange;
    this.onError = onError;
    this.audioContext = null;
    this.gainNode = null;
    this.turnTracker = new VoiceTurnTracker();
    this.pendingBySeq = new Map();
    this.expectedSeq = 1;
    this.nextStartTime = 0;
    this.activeSources = new Set();
    this.isPlaying = false;
    this.currentOutputRms = 0;
    this.lastStopLatencyMs = 0;
  }

  getCurrentOutputRms() {
    return this.isPlaying ? this.currentOutputRms : 0;
  }

  async ensureContext({ sampleRate = 16000, sinkId = null } = {}) {
    const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is unavailable in this environment.');
    }
    if (!this.audioContext) {
      this.audioContext = new AudioCtx({ sampleRate });
      this.gainNode = this.audioContext.createGain();
      this.gainNode.gain.value = 1.0;
      this.gainNode.connect(this.audioContext.destination);
    }
    if (sinkId && typeof this.audioContext.setSinkId === 'function') {
      try {
        await this.audioContext.setSinkId(sinkId);
      } catch {
        // Fallback silently to default output device if browser restricts sinkId
      }
    }
    if (this.audioContext.state === 'suspended') {
      try {
        await this.audioContext.resume();
      } catch (err) {
        const error = new Error('Audio playback blocked by browser autoplay policy.');
        error.cause = err;
        throw error;
      }
    }
    return this.audioContext;
  }

  beginTurn(turnId) {
    this.stop();
    this.turnTracker.beginTurn(turnId);
    this.expectedSeq = 1;
    this.pendingBySeq.clear();
  }

  /**
   * Queues an incoming TTS PCM16 audio chunk, reordering out-of-order packets strictly by seq
   * and rejecting duplicates or interrupted/stale turn frames.
   */
  async enqueueChunk({ turnId, seq, audioBase64, sampleRate = 16000, sinkId = null }) {
    if (!this.turnTracker.isCurrentTurn(turnId)) return false;
    if (typeof seq !== 'number' || seq < this.expectedSeq || this.pendingBySeq.has(seq)) {
      return false;
    }

    this.pendingBySeq.set(seq, { audioBase64, sampleRate, sinkId });
    await this._drainOrderedQueue(turnId);
    return true;
  }

  async _drainOrderedQueue(turnId) {
    while (this.pendingBySeq.has(this.expectedSeq)) {
      if (!this.turnTracker.isCurrentTurn(turnId)) return;
      const item = this.pendingBySeq.get(this.expectedSeq);
      this.pendingBySeq.delete(this.expectedSeq);
      this.expectedSeq += 1;

      if (!this.turnTracker.acceptAudioFrame(turnId, this.expectedSeq - 1)) continue;
      await this._schedulePcmChunk({ turnId, ...item });
    }
  }

  async _schedulePcmChunk({ turnId, audioBase64, sampleRate, sinkId }) {
    let ctx;
    try {
      ctx = await this.ensureContext({ sampleRate, sinkId });
    } catch (err) {
      this.onError(err);
      return;
    }

    if (!this.turnTracker.isCurrentTurn(turnId)) return;

    const pcmBytes = base64ToUint8Array(audioBase64);
    const floats = pcm16BytesToFloat32(pcmBytes);
    if (floats.length === 0) return;

    let sumSq = 0;
    for (let i = 0; i < floats.length; i += 1) {
      sumSq += floats[i] * floats[i];
    }
    this.currentOutputRms = Math.sqrt(sumSq / floats.length);

    const audioBuffer = ctx.createBuffer(1, floats.length, sampleRate);
    audioBuffer.copyToChannel(floats, 0);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(this.gainNode);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.005, this.nextStartTime);
    this.nextStartTime = startAt + audioBuffer.duration;

    if (!this.isPlaying) {
      this.isPlaying = true;
      this.onPlaybackStateChange(true);
    }

    this.activeSources.add(source);
    source.onended = () => {
      this.activeSources.delete(source);
      if (this.activeSources.size === 0 && this.isPlaying) {
        this.isPlaying = false;
        this.currentOutputRms = 0;
        this.onPlaybackStateChange(false);
      }
    };
    source.start(startAt);
  }

  /**
   * Immediately interrupts playback with a short smooth fade-out and drops queued chunks.
   */
  stop() {
    const t0 = performance.now();
    this.turnTracker.interruptCurrentTurn();
    this.pendingBySeq.clear();
    this.expectedSeq = 1;
    this.nextStartTime = 0;
    this.currentOutputRms = 0;

    if (this.audioContext && this.gainNode) {
      const now = this.audioContext.currentTime;
      try {
        this.gainNode.gain.cancelScheduledValues(now);
        this.gainNode.gain.setTargetAtTime(0, now, 0.01);
        this.gainNode.gain.setValueAtTime(1.0, now + 0.03);
      } catch {
        // ignore mock contexts without automation methods
      }
    }

    for (const source of this.activeSources) {
      try { source.stop(); source.disconnect(); } catch { /* ignore */ }
    }
    this.activeSources.clear();
    if (this.isPlaying) {
      this.isPlaying = false;
      this.onPlaybackStateChange(false);
    }
    this.lastStopLatencyMs = Number((performance.now() - t0).toFixed(3));
    return this.lastStopLatencyMs;
  }

  async destroy() {
    this.stop();
    if (this.audioContext) {
      try { await this.audioContext.close(); } catch { /* ignore */ }
      this.audioContext = null;
      this.gainNode = null;
    }
  }
}
