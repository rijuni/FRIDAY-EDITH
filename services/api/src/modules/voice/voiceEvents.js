import { VOICE_SERVER_EVENTS } from '@friday-edith/voice-core';

/**
 * Normalized provider-independent STT transcript payload.
 */
export function createSttTranscriptEvent({
  sessionId,
  turnId,
  seq,
  text,
  isFinal,
  language = 'en',
  provider,
  confidence = null
}) {
  return {
    type: isFinal ? VOICE_SERVER_EVENTS.STT_FINAL : VOICE_SERVER_EVENTS.STT_PARTIAL,
    sessionId,
    turnId,
    seq,
    text: String(text || '').trim(),
    isFinal: Boolean(isFinal),
    language: language || 'en',
    provider,
    ...(typeof confidence === 'number' ? { confidence } : {})
  };
}

/**
 * Normalized provider-independent TTS audio chunk payload.
 */
export function createTtsAudioEvent({
  sessionId,
  turnId,
  seq,
  audioBase64,
  mimeType = 'audio/pcm',
  sampleRate = 16000,
  language = 'en',
  voiceId = null,
  provider
}) {
  return {
    type: VOICE_SERVER_EVENTS.TTS_AUDIO,
    sessionId,
    turnId,
    seq,
    audioBase64,
    mimeType,
    sampleRate,
    language,
    voiceId,
    provider
  };
}
