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
  WAKE_WORD: 'wake_word',
  VAD: 'vad'
});

export const VOICE_VAD_BACKENDS = Object.freeze({
  SILERO_ONNX: 'silero_vad_v5_onnx',
  ENERGY_FALLBACK: 'energy_fallback'
});

export const DEFAULT_VAD_CONFIG = Object.freeze({
  continuousMode: false,
  vadSensitivity: 0.5,
  silenceThresholdMs: 700,
  minSpeechMs: 200,
  maxUtteranceMs: 30000,
  preSpeechBufferMs: 384,
  postSpeechBufferMs: 160,
  frameDurationMs: 32,
  echoCancellationEnabled: true,
  noiseSuppressionEnabled: true,
  autoGainControlEnabled: true,
  interruptionSensitivity: 0.65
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

export const GLOBAL_PTT_SHORTCUT_RE = /^(?:(?:CommandOrControl|Control|Ctrl|Alt|Option|Shift|Super|Meta)\+){1,3}(?:Space|Tab|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|F[1-9]|F1[0-9]|F2[0-4]|[A-Z0-9]|[\[\]\\;',./`=-])$/;

export const DEFAULT_VOICE_SETTINGS = Object.freeze({
  languageMode: 'auto',
  sttProvider: 'deepgram',
  ttsProvider: 'elevenlabs',
  voiceId: null,
  speakingSpeed: 1.0,
  wakeWordEnabled: false,
  wakeWordSensitivity: 0.5,
  pttMode: 'hold',
  preferredInputDeviceId: null,
  preferredOutputDeviceId: null,
  continuousMode: false,
  vadSensitivity: 0.5,
  silenceThresholdMs: 700,
  minSpeechMs: 200,
  echoCancellationEnabled: true,
  noiseSuppressionEnabled: true,
  autoGainControlEnabled: true,
  interruptionSensitivity: 0.65,
  globalPttShortcut: 'CommandOrControl+Shift+Space',
  closeToTray: true,
  startMinimized: false
});
