import { create } from 'zustand';
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_SERVER_EVENTS,
  VOICE_STATES,
  VadTurnDetector,
  VoiceSessionClient
} from '@friday-edith/voice-core';
import { apiFetch, safeParseJson } from '../lib/apiClient.js';
import { uint8ArrayToBase64 } from '../features/friday/voice/audioUtils.js';
import { LocalVadManager } from '../features/friday/voice/sileroVadClient.js';
import { WebAudioCaptureManager } from '../features/friday/voice/webAudioCapture.js';
import { WebAudioPlaybackScheduler } from '../features/friday/voice/webAudioPlayback.js';

function resolveVoiceWsUrl(conversationId = null) {
  const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
  if (typeof window !== 'undefined' && window.location) {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${protocol}//${window.location.host}/v1/friday/voice/ws${qs}`;
  }
  return `ws://localhost:3000/v1/friday/voice/ws${qs}`;
}

const INITIAL_VOICE_STATE = {
  voiceState: VOICE_STATES.IDLE,
  voiceSettings: { ...DEFAULT_VOICE_SETTINGS },
  voiceCapabilities: null,
  isLoadingSettings: false,
  isConnected: false,
  sessionId: null,
  activeConversationId: null,
  activeTurnId: 0,
  partialTranscript: '',
  finalTranscript: '',
  assistantTranscript: '',
  detectedLanguage: 'en',
  isCapturingAudio: false,
  isPlayingAudio: false,
  isContinuousModeActive: false,
  isSpeechDetected: false,
  vadReady: false,
  vadBackend: null,
  vadFallbackReason: null,
  vadInferenceMs: null,
  lastInterruptLatencyMs: null,
  audioProcessingStatus: null,
  voiceError: null,
  _client: null,
  _capture: null,
  _playback: null,
  _vad: null,
  _turnDetector: null,
  _serverTurnFinished: false
};

export const useVoiceStore = create((set, get) => ({
  ...INITIAL_VOICE_STATE,

  clearVoiceError: () => set({ voiceError: null }),

  fetchVoiceSettings: async () => {
    set({ isLoadingSettings: true, voiceError: null });
    try {
      const res = await apiFetch('/v1/friday/voice/settings');
      const payload = await safeParseJson(res);
      if (!res.ok || !payload?.data?.settings) {
        throw new Error(payload?.message || 'Unable to load voice preferences.');
      }
      set({ voiceSettings: payload.data.settings, isLoadingSettings: false });
      return payload.data.settings;
    } catch (err) {
      set({ isLoadingSettings: false, voiceError: err?.message || 'Unable to load voice preferences.' });
      return null;
    }
  },

  updateVoiceSettings: async (updates) => {
    set({ voiceError: null });
    try {
      const res = await apiFetch('/v1/friday/voice/settings', {
        method: 'PATCH',
        body: JSON.stringify(updates)
      });
      const payload = await safeParseJson(res);
      if (!res.ok || !payload?.data?.settings) {
        throw new Error(payload?.message || 'Unable to save voice preferences.');
      }
      const nextSettings = payload.data.settings;
      set({ voiceSettings: nextSettings });
      const { _client, _turnDetector } = get();
      if (_client) _client.updateConfig(nextSettings);
      if (_turnDetector) _turnDetector.updateOptions(nextSettings);
      return nextSettings;
    } catch (err) {
      set({ voiceError: err?.message || 'Unable to save voice preferences.' });
      return null;
    }
  },

  fetchVoiceCapabilities: async () => {
    try {
      const res = await apiFetch('/v1/friday/voice/capabilities');
      const payload = await safeParseJson(res);
      if (res.ok && payload?.data?.capabilities) {
        set({ voiceCapabilities: payload.data.capabilities });
        return payload.data.capabilities;
      }
      return null;
    } catch {
      return null;
    }
  },

  connectVoiceSession: async ({
    conversationId = null,
    createSocket = null,
    captureManager = null,
    playbackScheduler = null
  } = {}) => {
    const prev = get();
    if (prev._client) prev._client.disconnect();
    if (prev._vad) await prev._vad.destroy();
    if (prev._capture) await prev._capture.stop();
    if (prev._playback) await prev._playback.destroy();

    const playback = playbackScheduler || new WebAudioPlaybackScheduler({
      onPlaybackStateChange: (playing) => {
        const cur = get();
        set({ isPlayingAudio: playing });
        if (
          !playing
          && cur.isContinuousModeActive
          && cur._serverTurnFinished
          && cur.voiceState !== VOICE_STATES.INTERRUPTED
          && cur.voiceState !== VOICE_STATES.ERROR
        ) {
          cur._vad?.reset?.();
          cur._turnDetector?.reset?.();
          set({
            voiceState: VOICE_STATES.LISTENING,
            isSpeechDetected: false
          });
        }
      },
      onError: (err) => set({ voiceError: err?.message || 'Audio playback failed.' })
    });

    const capture = captureManager || new WebAudioCaptureManager({
      onRawFrame: (bytes) => {
        const cur = get();
        if (cur.isContinuousModeActive) {
          cur._vad?.processFrame(bytes);
        } else if (cur.isCapturingAudio) {
          cur.sendVoiceAudioFrame(uint8ArrayToBase64(bytes));
        }
      },
      onAudioProcessingStatus: (status) => {
        const cur = get();
        set({ audioProcessingStatus: status });
        cur._turnDetector?.setEchoCancellationActive?.(Boolean(status?.echoCancellationActive));
      },
      onDeviceLost: (err) => {
        const cur = get();
        cur._vad?.destroy?.();
        set({
          isCapturingAudio: false,
          isContinuousModeActive: false,
          isSpeechDetected: false,
          vadReady: false,
          voiceState: VOICE_STATES.ERROR,
          voiceError: err?.message || 'Audio input device disconnected.'
        });
      },
      onError: (err) => {
        const cur = get();
        if (cur.isContinuousModeActive) {
          cur._vad?.destroy?.();
        }
        set({
          isCapturingAudio: false,
          isContinuousModeActive: false,
          isSpeechDetected: false,
          vadReady: false,
          voiceError: err?.message || 'Microphone capture failed.'
        });
      }
    });

    const wsUrl = resolveVoiceWsUrl(conversationId);
    const client = new VoiceSessionClient({
      url: wsUrl,
      createSocket,
      onStateChange: (nextState, meta = {}) => {
        const cur = get();
        if (nextState === VOICE_STATES.INTERRUPTED) {
          playback.stop();
        }
        if (nextState === VOICE_STATES.ERROR) {
          if (cur.isContinuousModeActive) {
            cur._capture?.stop?.();
            cur._vad?.destroy?.();
            set({
              isContinuousModeActive: false,
              isCapturingAudio: false,
              isSpeechDetected: false,
              vadReady: false
            });
          }
          set({
            voiceState: VOICE_STATES.ERROR,
            ...(meta.error ? { voiceError: meta.error } : {})
          });
          return;
        }
        if (nextState === VOICE_STATES.IDLE) {
          // Wait until browser TTS audio buffers finish playing before exiting SPEAKING
          if (cur.isPlayingAudio || playback.isPlaying) {
            set({ _serverTurnFinished: true });
            return;
          }
          if (cur.isContinuousModeActive && cur._client?.socket) {
            cur._vad?.reset?.();
            cur._turnDetector?.reset?.();
            set({
              _serverTurnFinished: true,
              voiceState: VOICE_STATES.LISTENING,
              isSpeechDetected: false
            });
            return;
          }
        }
        set({
          voiceState: nextState,
          ...(meta.error ? { voiceError: meta.error } : {})
        });
      },
      onEvent: (msg) => {
        const cur = get();
        if (msg.type === VOICE_SERVER_EVENTS.SESSION_READY) {
          const nextSettings = msg.settings ? { ...DEFAULT_VOICE_SETTINGS, ...msg.settings } : cur.voiceSettings;
          cur._turnDetector?.updateOptions?.(nextSettings);
          set({
            isConnected: true,
            sessionId: msg.sessionId || null,
            activeConversationId: msg.conversationId || conversationId,
            voiceSettings: nextSettings,
            voiceError: null
          });
        } else if (msg.type === VOICE_SERVER_EVENTS.STT_PARTIAL) {
          set({ partialTranscript: msg.text || '', ...(msg.language ? { detectedLanguage: msg.language } : {}) });
        } else if (msg.type === VOICE_SERVER_EVENTS.STT_FINAL) {
          set({
            finalTranscript: msg.text || '',
            partialTranscript: '',
            ...(msg.language ? { detectedLanguage: msg.language } : {})
          });
        } else if (msg.type === VOICE_SERVER_EVENTS.ASSISTANT_TEXT) {
          set({ assistantTranscript: msg.text || '' });
        } else if (msg.type === VOICE_SERVER_EVENTS.TTS_AUDIO) {
          set({ _serverTurnFinished: false });
          playback.enqueueChunk({
            turnId: msg.turnId,
            seq: msg.seq,
            audioBase64: msg.audioBase64,
            sampleRate: msg.sampleRate || 16000,
            sinkId: get().voiceSettings.preferredOutputDeviceId || null
          });
        } else if (msg.type === VOICE_SERVER_EVENTS.TTS_END) {
          if (msg.turnId && cur.activeTurnId && msg.turnId !== cur.activeTurnId) return;
          set({ _serverTurnFinished: true });
          const after = get();
          if (
            after.isContinuousModeActive
            && !playback.isPlaying
            && !after.isPlayingAudio
            && after.voiceState !== VOICE_STATES.INTERRUPTED
            && after.voiceState !== VOICE_STATES.ERROR
          ) {
            after._vad?.reset?.();
            after._turnDetector?.reset?.();
            set({ voiceState: VOICE_STATES.LISTENING, isSpeechDetected: false });
          }
        } else if (msg.type === VOICE_SERVER_EVENTS.ERROR) {
          set({ voiceError: msg.message || 'Voice session encountered an error.' });
        }
      }
    });

    client.connect();
    set({
      _client: client,
      _capture: capture,
      _playback: playback,
      activeConversationId: conversationId,
      voiceError: null
    });
    return client;
  },

  _handleVadObservation: (observation) => {
    const state = get();
    if (!state.isContinuousModeActive || !observation?.frame) return;
    const { _client, _playback, _turnDetector, voiceSettings } = state;
    if (!_client || !_turnDetector) return;

    const isAssistantSpeaking = state.voiceState === VOICE_STATES.SPEAKING
      || state.isPlayingAudio
      || Boolean(_playback?.isPlaying);
    const assistantOutputRms = _playback?.getCurrentOutputRms?.() || 0;

    const events = _turnDetector.processFrame({
      frame: observation.frame,
      probability: observation.probability,
      rms: observation.rms,
      isAssistantSpeaking,
      assistantOutputRms
    });

    for (const ev of events) {
      if (ev.type === 'barge_in') {
        const t0 = performance.now();
        const stopDurationMs = _playback?.stop?.() ?? 0;
        _client.interrupt();
        const nextTurnId = _client.startTurn({
          activationMode: 'vad',
          languageMode: voiceSettings.languageMode || 'auto'
        });
        _playback?.beginTurn?.(nextTurnId);
        const totalInterruptMs = Number(Math.max(stopDurationMs, performance.now() - t0).toFixed(3));
        set({
          voiceState: VOICE_STATES.LISTENING,
          activeTurnId: nextTurnId,
          isSpeechDetected: true,
          partialTranscript: '',
          finalTranscript: '',
          assistantTranscript: '',
          vadInferenceMs: observation.inferenceMs ?? null,
          lastInterruptLatencyMs: totalInterruptMs,
          _serverTurnFinished: false
        });
        for (const buffered of ev.bufferedFrames) {
          _client.sendAudioFrame(uint8ArrayToBase64(buffered), nextTurnId);
        }
      } else if (ev.type === 'speech_start') {
        const turnId = _client.startTurn({
          activationMode: 'vad',
          languageMode: voiceSettings.languageMode || 'auto'
        });
        _playback?.beginTurn?.(turnId);
        set({
          voiceState: VOICE_STATES.LISTENING,
          activeTurnId: turnId,
          isSpeechDetected: true,
          partialTranscript: '',
          finalTranscript: '',
          assistantTranscript: '',
          vadInferenceMs: observation.inferenceMs ?? null,
          _serverTurnFinished: false
        });
        for (const buffered of ev.bufferedFrames) {
          _client.sendAudioFrame(uint8ArrayToBase64(buffered), turnId);
        }
      } else if (ev.type === 'speech_frame') {
        _client.sendAudioFrame(uint8ArrayToBase64(ev.frame));
      } else if (ev.type === 'speech_discard') {
        if (get().isSpeechDetected) set({ isSpeechDetected: false });
      } else if (ev.type === 'speech_end') {
        set({ isSpeechDetected: false, vadInferenceMs: observation.inferenceMs ?? null });
        _client.endTurn();
      }
    }
  },

  startContinuousVoice: async ({
    conversationId = null,
    createSocket = null,
    captureManager = null,
    playbackScheduler = null,
    vadManager = null,
    turnDetector = null
  } = {}) => {
    const existing = get();
    if (
      !existing._client
      || (conversationId && conversationId !== existing.activeConversationId)
      || captureManager
      || playbackScheduler
      || createSocket
    ) {
      await get().connectVoiceSession({
        conversationId,
        createSocket,
        captureManager,
        playbackScheduler
      });
    }

    const cur = get();
    const settings = cur.voiceSettings || DEFAULT_VOICE_SETTINGS;
    const detector = turnDetector || new VadTurnDetector(settings);
    const vad = vadManager || new LocalVadManager({
      allowFallback: true,
      onResult: (obs) => get()._handleVadObservation(obs),
      onError: (err) => set({ voiceError: err?.message || 'Local VAD error.' })
    });

    if (vadManager && !vadManager.onResult) {
      vadManager.onResult = (obs) => get()._handleVadObservation(obs);
    } else if (vadManager && vadManager.onResult) {
      const originalOnResult = vadManager.onResult;
      vadManager.onResult = (obs) => {
        originalOnResult(obs);
        get()._handleVadObservation(obs);
      };
    }

    if (cur._vad && cur._vad !== vad) {
      await cur._vad.destroy();
    }

    set({
      _vad: vad,
      _turnDetector: detector,
      isContinuousModeActive: true,
      vadReady: false,
      isSpeechDetected: false,
      voiceError: null
    });

    let vadMeta;
    try {
      vadMeta = await vad.init();
    } catch (err) {
      set({
        isContinuousModeActive: false,
        vadReady: false,
        voiceState: VOICE_STATES.ERROR,
        voiceError: err?.message || 'Unable to initialize local Voice Activity Detection.'
      });
      return false;
    }

    set({
      vadReady: true,
      vadBackend: vadMeta.backend,
      vadFallbackReason: vadMeta.fallbackReason || null
    });

    const capture = get()._capture;
    if (!capture) {
      await vad.destroy();
      set({ isContinuousModeActive: false, vadReady: false });
      return false;
    }

    const started = await capture.start({
      deviceId: settings.preferredInputDeviceId || null,
      echoCancellation: settings.echoCancellationEnabled !== false,
      noiseSuppression: settings.noiseSuppressionEnabled !== false,
      autoGainControl: settings.autoGainControlEnabled !== false
    });

    if (!started) {
      await vad.destroy();
      set({
        _vad: null,
        _turnDetector: null,
        isContinuousModeActive: false,
        isCapturingAudio: false,
        vadReady: false,
        voiceState: VOICE_STATES.ERROR
      });
      return false;
    }

    const procStatus = capture.getAudioProcessingStatus?.() || {
      echoCancellationSupported: true,
      echoCancellationActive: settings.echoCancellationEnabled !== false,
      noiseSuppressionActive: settings.noiseSuppressionEnabled !== false,
      autoGainControlActive: settings.autoGainControlEnabled !== false
    };
    detector.setEchoCancellationActive(Boolean(procStatus.echoCancellationActive));

    set({
      isCapturingAudio: true,
      audioProcessingStatus: procStatus,
      voiceState: VOICE_STATES.LISTENING,
      _serverTurnFinished: false
    });
    return true;
  },

  stopContinuousVoice: async () => {
    const { _client, _capture, _playback, _vad, _turnDetector } = get();
    set({
      isContinuousModeActive: false,
      isSpeechDetected: false,
      vadReady: false
    });
    if (_capture) await _capture.stop();
    if (_vad) await _vad.destroy();
    if (_playback) _playback.stop();
    if (_turnDetector) _turnDetector.reset();
    if (_client && _client.turnTracker.activeTurnId > 0) {
      _client.interrupt();
    }
    set({
      _vad: null,
      _turnDetector: null,
      isCapturingAudio: false,
      voiceState: VOICE_STATES.IDLE
    });
  },

  startVoiceTurn: ({ activationMode = 'ptt' } = {}) => {
    const { _client, _playback, voiceSettings } = get();
    if (!_client) return 0;
    const turnId = _client.startTurn({
      activationMode,
      languageMode: voiceSettings.languageMode || 'auto'
    });
    if (_playback) _playback.beginTurn(turnId);
    set({
      activeTurnId: turnId,
      partialTranscript: '',
      finalTranscript: '',
      assistantTranscript: '',
      _serverTurnFinished: false,
      voiceError: null
    });
    return turnId;
  },

  startMicrophoneTurn: async ({ activationMode = 'ptt' } = {}) => {
    const { _client, _capture, voiceSettings } = get();
    if (!_client || !_capture) return 0;
    const turnId = get().startVoiceTurn({ activationMode });
    if (!turnId) return 0;
    const started = await _capture.start({
      deviceId: voiceSettings.preferredInputDeviceId || null,
      echoCancellation: voiceSettings.echoCancellationEnabled !== false,
      noiseSuppression: voiceSettings.noiseSuppressionEnabled !== false,
      autoGainControl: voiceSettings.autoGainControlEnabled !== false
    });
    if (!started) {
      _client.interrupt();
      set({ isCapturingAudio: false });
      return 0;
    }
    set({
      isCapturingAudio: true,
      audioProcessingStatus: _capture.getAudioProcessingStatus?.() || null
    });
    return turnId;
  },

  stopMicrophoneTurn: async ({ speakText = null } = {}) => {
    const { _capture, _client } = get();
    if (_capture) await _capture.stop();
    set({ isCapturingAudio: false });
    if (!_client) return false;
    if (speakText) {
      return _client.send({
        type: 'turn.end',
        turnId: _client.turnTracker.activeTurnId,
        speakText
      });
    }
    return _client.endTurn();
  },

  sendVoiceAudioFrame: (pcmBase64) => {
    const client = get()._client;
    if (!client) return false;
    return client.sendAudioFrame(pcmBase64);
  },

  endVoiceTurn: () => {
    const client = get()._client;
    if (!client) return false;
    return client.endTurn();
  },

  interruptVoice: () => {
    const { _client, _capture, _playback, isContinuousModeActive } = get();
    const stopMs = _playback ? _playback.stop() : 0;
    if (!isContinuousModeActive && _capture && _capture.isCapturing) {
      _capture.stop();
      set({ isCapturingAudio: false });
    }
    set({ isSpeechDetected: false, lastInterruptLatencyMs: stopMs });
    if (!_client) return 0;
    return _client.interrupt();
  },

  disconnectVoiceSession: async () => {
    const { _client, _capture, _playback, _vad, _turnDetector } = get();
    set({ isContinuousModeActive: false, isSpeechDetected: false, vadReady: false });
    if (_vad) await _vad.destroy();
    if (_turnDetector) _turnDetector.reset();
    if (_capture) await _capture.stop();
    if (_playback) await _playback.destroy();
    if (_client) _client.disconnect();
    set({
      _client: null,
      _capture: null,
      _playback: null,
      _vad: null,
      _turnDetector: null,
      isCapturingAudio: false,
      isPlayingAudio: false,
      isConnected: false,
      sessionId: null,
      activeTurnId: 0,
      voiceState: VOICE_STATES.IDLE
    });
  },

  resetVoiceStore: () => {
    const { _client, _capture, _playback, _vad, _turnDetector } = get();
    if (_vad) _vad.destroy();
    if (_turnDetector) _turnDetector.reset();
    if (_capture) _capture.stop();
    if (_playback) _playback.destroy();
    if (_client) _client.disconnect();
    set({ ...INITIAL_VOICE_STATE });
  }
}));
