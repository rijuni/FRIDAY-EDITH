import { DEFAULT_VAD_CONFIG } from './contracts.js';

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function vadSensitivityToThreshold(vadSensitivity = 0.5) {
  const s = clamp(Number(vadSensitivity ?? 0.5), 0.1, 0.95);
  // 0.1 -> ~0.78, 0.5 -> 0.50, 0.95 -> ~0.18
  return Number(clamp(0.85 - s * 0.7, 0.15, 0.85).toFixed(3));
}

export function interruptionSensitivityToThreshold(interruptionSensitivity = 0.65) {
  const s = clamp(Number(interruptionSensitivity ?? 0.65), 0.1, 0.95);
  // Higher sensitivity lowers threshold gently while staying strictly above idle threshold
  return Number(clamp(0.92 - s * 0.4, 0.52, 0.90).toFixed(3));
}

/**
 * Deterministic, bounded-memory Voice Activity & End-of-Utterance detector.
 * Processes per-frame local speech probabilities, handles pre/post-speech buffers,
 * preserves natural English/Hindi mid-sentence pauses below silenceThresholdMs,
 * and triggers local barge-in (< 100 ms) during assistant TTS playback while
 * filtering acoustic speaker echo.
 */
export class VadTurnDetector {
  constructor(options = {}) {
    this.updateOptions(options);
    this.reset();
  }

  updateOptions(options = {}) {
    this.frameDurationMs = Number(options.frameDurationMs || DEFAULT_VAD_CONFIG.frameDurationMs);
    this.silenceThresholdMs = clamp(Number(options.silenceThresholdMs ?? DEFAULT_VAD_CONFIG.silenceThresholdMs), 250, 5000);
    this.minSpeechMs = clamp(Number(options.minSpeechMs ?? DEFAULT_VAD_CONFIG.minSpeechMs), 64, 2000);
    this.maxUtteranceMs = clamp(Number(options.maxUtteranceMs ?? DEFAULT_VAD_CONFIG.maxUtteranceMs), 2000, 120000);
    this.preSpeechBufferMs = clamp(Number(options.preSpeechBufferMs ?? DEFAULT_VAD_CONFIG.preSpeechBufferMs), 64, 2000);
    this.postSpeechBufferMs = clamp(Number(options.postSpeechBufferMs ?? DEFAULT_VAD_CONFIG.postSpeechBufferMs), 0, 1000);

    this.vadSensitivity = Number(options.vadSensitivity ?? DEFAULT_VAD_CONFIG.vadSensitivity);
    this.interruptionSensitivity = Number(options.interruptionSensitivity ?? DEFAULT_VAD_CONFIG.interruptionSensitivity);
    this.speechProbThreshold = typeof options.speechProbThreshold === 'number'
      ? clamp(options.speechProbThreshold, 0.05, 0.98)
      : vadSensitivityToThreshold(this.vadSensitivity);
    this.interruptionProbThreshold = typeof options.interruptionProbThreshold === 'number'
      ? clamp(options.interruptionProbThreshold, 0.2, 0.98)
      : interruptionSensitivityToThreshold(this.interruptionSensitivity);

    this.echoCancellationActive = options.echoCancellationEnabled !== false && options.echoCancellationActive !== false;
    this.interruptionMinFrames = Number(
      options.interruptionMinFrames || (this.echoCancellationActive ? 2 : 3)
    );
    this.minSpeakingEnergyRatio = Number(options.minSpeakingEnergyRatio || 1.15);

    this.maxPreFrames = Math.max(1, Math.ceil(this.preSpeechBufferMs / this.frameDurationMs));
  }

  setEchoCancellationActive(active) {
    this.echoCancellationActive = Boolean(active);
    this.interruptionMinFrames = this.echoCancellationActive ? 2 : 3;
  }

  reset() {
    this.phase = 'idle'; // 'idle' | 'candidate' | 'speech'
    this.preSpeechRing = [];
    this.candidateFrames = [];
    this.speechAccumMs = 0;
    this.candidateSilenceMs = 0;
    this.utteranceDurationMs = 0;
    this.silenceAccumMs = 0;
    this.bargeInFrames = 0;
    this.bargeInEmittedForCurrentPlayback = false;
  }

  clearPlaybackInterruptionLock() {
    this.bargeInFrames = 0;
    this.bargeInEmittedForCurrentPlayback = false;
  }

  _pushPreFrame(frame) {
    this.preSpeechRing.push(frame);
    while (this.preSpeechRing.length > this.maxPreFrames) {
      this.preSpeechRing.shift();
    }
  }

  /**
   * Feeds a single local VAD observation.
   *
   * @param {{
   *   frame: any,
   *   probability: number,
   *   rms?: number,
   *   isAssistantSpeaking?: boolean,
   *   assistantOutputRms?: number,
   *   frameDurationMs?: number
   * }} input
   * @returns {Array<{ type: string, [key: string]: any }>}
   */
  processFrame({
    frame,
    probability,
    rms = 0,
    isAssistantSpeaking = false,
    assistantOutputRms = 0,
    frameDurationMs = this.frameDurationMs
  }) {
    const events = [];
    const prob = Number.isFinite(probability) ? probability : 0;

    // 1. Barge-in monitoring path while Friday is speaking
    if (isAssistantSpeaking) {
      this._pushPreFrame(frame);

      if (this.bargeInEmittedForCurrentPlayback) {
        return events;
      }

      // Ensure stale pre-playback utterance state does not carry into TTS playback monitoring
      if (this.phase !== 'idle') {
        this.phase = 'idle';
        this.candidateFrames = [];
        this.speechAccumMs = 0;
        this.candidateSilenceMs = 0;
        this.utteranceDurationMs = 0;
        this.silenceAccumMs = 0;
      }

      const effectiveThreshold = this.echoCancellationActive
        ? this.interruptionProbThreshold
        : Math.min(0.92, this.interruptionProbThreshold + 0.08);

      // Echo guard when browser hardware/OS AEC is absent or weak
      const looksLikeSpeakerBleed = !this.echoCancellationActive
        && assistantOutputRms > 0.02
        && rms < assistantOutputRms * this.minSpeakingEnergyRatio
        && prob < 0.88;

      if (prob >= effectiveThreshold && !looksLikeSpeakerBleed) {
        this.bargeInFrames += 1;
        if (this.bargeInFrames >= this.interruptionMinFrames) {
          this.bargeInFrames = 0;
          this.bargeInEmittedForCurrentPlayback = true;
          this.phase = 'speech';
          this.utteranceDurationMs = this.preSpeechRing.length * frameDurationMs;
          this.silenceAccumMs = 0;
          const bufferedFrames = this.preSpeechRing.splice(0, this.preSpeechRing.length);
          events.push({
            type: 'barge_in',
            probability: prob,
            bufferedFrames,
            interruptionFrames: this.interruptionMinFrames
          });
        }
      } else {
        this.bargeInFrames = 0;
      }
      return events;
    }

    // Assistant is not speaking -> reset playback barge-in guard
    this.bargeInFrames = 0;
    this.bargeInEmittedForCurrentPlayback = false;

    const isSpeech = prob >= this.speechProbThreshold;

    // 2. Idle: hold only a small bounded pre-speech ring buffer locally
    if (this.phase === 'idle') {
      this._pushPreFrame(frame);
      if (isSpeech) {
        this.phase = 'candidate';
        this.candidateFrames = [frame];
        this.preSpeechRing.pop(); // prevent duplicating current frame across ring & candidateFrames
        this.speechAccumMs = frameDurationMs;
        this.candidateSilenceMs = 0;

        if (this.speechAccumMs >= this.minSpeechMs) {
          this.phase = 'speech';
          const bufferedFrames = [...this.preSpeechRing.splice(0), ...this.candidateFrames.splice(0)];
          this.utteranceDurationMs = bufferedFrames.length * frameDurationMs;
          this.silenceAccumMs = 0;
          events.push({ type: 'speech_start', probability: prob, bufferedFrames });
        }
      }
      return events;
    }

    // 3. Candidate onset confirmation: reject short non-speech clicks cleanly
    if (this.phase === 'candidate') {
      this.candidateFrames.push(frame);
      if (isSpeech) {
        this.speechAccumMs += frameDurationMs;
        this.candidateSilenceMs = 0;
        if (this.speechAccumMs >= this.minSpeechMs) {
          this.phase = 'speech';
          const bufferedFrames = [...this.preSpeechRing.splice(0), ...this.candidateFrames.splice(0)];
          this.utteranceDurationMs = bufferedFrames.length * frameDurationMs;
          this.silenceAccumMs = 0;
          events.push({ type: 'speech_start', probability: prob, bufferedFrames });
        }
      } else {
        this.candidateSilenceMs += frameDurationMs;
        if (this.candidateSilenceMs >= Math.min(192, Math.max(96, this.minSpeechMs))) {
          const discardedDurationMs = this.speechAccumMs;
          for (const f of this.candidateFrames) this._pushPreFrame(f);
          this.candidateFrames = [];
          this.speechAccumMs = 0;
          this.candidateSilenceMs = 0;
          this.phase = 'idle';
          events.push({ type: 'speech_discard', reason: 'below_min_speech', speechDurationMs: discardedDurationMs });
        }
      }
      return events;
    }

    // 4. Active speech utterance: stream live audio & measure trailing pause until end-of-utterance
    this.utteranceDurationMs += frameDurationMs;

    if (isSpeech) {
      this.silenceAccumMs = 0;
      events.push({ type: 'speech_frame', frame, probability: prob });
    } else {
      this.silenceAccumMs += frameDurationMs;
      if (this.silenceAccumMs <= this.postSpeechBufferMs) {
        events.push({ type: 'speech_frame', frame, probability: prob, isPostSpeechPadding: true });
      }
    }

    if (this.silenceAccumMs >= this.silenceThresholdMs || this.utteranceDurationMs >= this.maxUtteranceMs) {
      const reason = this.utteranceDurationMs >= this.maxUtteranceMs
        ? 'max_utterance_timeout'
        : 'silence_timeout';
      const utteranceDurationMs = this.utteranceDurationMs;
      const silenceDurationMs = this.silenceAccumMs;
      this.phase = 'idle';
      this.utteranceDurationMs = 0;
      this.silenceAccumMs = 0;
      events.push({
        type: 'speech_end',
        reason,
        utteranceDurationMs,
        silenceDurationMs
      });
    }

    return events;
  }
}
