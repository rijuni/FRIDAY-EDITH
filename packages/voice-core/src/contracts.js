/**
 * Canonical Phase 4 Voice Contracts shared across Web, Windows Desktop, and Node API.
 */

export const VOICE_STATES = Object.freeze({
  IDLE: 'IDLE',
  WAKE_WORD_DETECTED: 'WAKE_WORD_DETECTED',
  LISTENING: 'LISTENING',
  PROCESSING: 'PROCESSING',
  THINKING: 'THINKING',
  SPEAKING: 'SPEAKING',
  INTERRUPTED: 'INTERRUPTED',
  ERROR: 'ERROR'
});

export const VOICE_LANGUAGES = Object.freeze({
  AUTO: 'auto',
  EN: 'en',
  HI: 'hi'
});

export const VOICE_ACTIVATION_MODES = Object.freeze({
  PTT: 'ptt',
  WAKE_WORD: 'wake_word'
});

export const VOICE_CLIENT_EVENTS = Object.freeze({
  SESSION_CONFIG: 'session.config',
  TURN_START: 'turn.start',
  AUDIO_FRAME: 'audio.frame',
  TURN_END: 'turn.end',
  INTERRUPT: 'turn.interrupt',
  PING: 'ping'
});

export const VOICE_SERVER_EVENTS = Object.freeze({
  SESSION_READY: 'session.ready',
  STATE_CHANGE: 'state.change',
  STT_PARTIAL: 'stt.partial',
  STT_FINAL: 'stt.final',
  ASSISTANT_TEXT: 'assistant.text',
  TTS_AUDIO: 'tts.audio',
  TTS_END: 'tts.end',
  ERROR: 'error',
  PONG: 'pong'
});

export const DEFAULT_VOICE_SETTINGS = Object.freeze({
  languageMode: 'auto',
  sttProvider: 'deepgram',
  ttsProvider: 'elevenlabs',
  voiceId: 'rachel',
  speakingSpeed: 1.0,
  wakeWordEnabled: false,
  wakeWordSensitivity: 0.5,
  pttMode: 'hold',
  preferredInputDeviceId: null,
  preferredOutputDeviceId: null
});
