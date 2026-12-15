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
import {
  WebAudioCaptureManager,
  enumerateAudioDevices,
  watchAudioDeviceChanges
} from '../features/friday/voice/webAudioCapture.js';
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
  inputDevices: [],
  outputDevices: [],
  deviceFallbackNotice: null,
  isPttActive: false,
  isDesktopApp: false,
  desktopInfo: null,
  shortcutStatus: null,
  voiceError: null,
  _client: null,
  _capture: null,
  _playback: null,
  _vad: null,
  _turnDetector: null,
  _serverTurnFinished: false,
  _desktopBridge: null,
  _desktopUnsubscribers: [],
  _deviceWatchUnsubscribe: null
};

export const useVoiceStore = create((set, get) => ({
  ...INITIAL_VOICE_STATE,

  clearVoiceError: () => set({ voiceError: null }),
  clearDeviceFallbackNotice: () => set({ deviceFallbackNotice: null }),

  _syncDesktopVoiceState: (bridgeArg = null) => {
    const bridge = bridgeArg || get()._desktopBridge || (typeof window !== 'undefined' ? window.fridayDesktop : null);
    if (!bridge || typeof bridge.syncVoiceState !== 'function') return;
    const s = get();
    bridge.syncVoiceState({
      voiceState: s.voiceState,
      isConnected: s.isConnected,
      isCapturingAudio: s.isCapturingAudio,
      isContinuousModeActive: s.isContinuousModeActive,
      pttMode: s.voiceSettings?.pttMode || 'hold'
    });
  },

  refreshAudioDevices: async ({ mediaDevicesApi = undefined } = {}) => {
    try {
      const { inputs, outputs } = await enumerateAudioDevices(mediaDevicesApi);
      const cur = get();
      const prefIn = cur.voiceSettings?.preferredInputDeviceId;
      const prefOut = cur.voiceSettings?.preferredOutputDeviceId;
      let notice = cur.deviceFallbackNotice;

      if (prefIn && inputs.length > 0 && !inputs.some((d) => d.deviceId === prefIn)) {
        notice = 'Preferred microphone was disconnected; using system default microphone.';
        set({
          voiceSettings: { ...cur.voiceSettings, preferredInputDeviceId: null },
          deviceFallbackNotice: notice
        });
      }
      if (prefOut && outputs.length > 0 && !outputs.some((d) => d.deviceId === prefOut)) {
        notice = 'Preferred speaker was disconnected; using system default speaker.';
        set({
          voiceSettings: { ...get().voiceSettings, preferredOutputDeviceId: null },
          deviceFallbackNotice: notice
        });
        if (cur._playback?.audioContext && typeof cur._playback.audioContext.setSinkId === 'function') {
          try { await cur._playback.audioContext.setSinkId(''); } catch { /* ignore */ }
        }
      }

      set({ inputDevices: inputs, outputDevices: outputs });
      return { inputs, outputs };
    } catch {
      return { inputs: [], outputs: [] };
    }
  },

  attachDeviceChangeListener: ({ mediaDevicesApi = undefined } = {}) => {
    const prevUnsub = get()._deviceWatchUnsubscribe;
    if (typeof prevUnsub === 'function') prevUnsub();
    const unsub = watchAudioDeviceChanges(() => {
      get().refreshAudioDevices({ mediaDevicesApi });
    }, mediaDevicesApi);
    set({ _deviceWatchUnsubscribe: unsub });
    return unsub;
  },

  fetchVoiceSettings: async () => {
    set({ isLoadingSettings: true, voiceError: null });
    try {
      const res = await apiFetch('/v1/friday/voice/settings');
      const payload = await safeParseJson(res);
      if (!res.ok || !payload?.data?.settings) {
        throw new Error(payload?.message || 'Unable to load voice preferences.');
      }
      const nextSettings = { ...DEFAULT_VOICE_SETTINGS, ...payload.data.settings };
      set({ voiceSettings: nextSettings, isLoadingSettings: false });
      const bridge = get()._desktopBridge || (typeof window !== 'undefined' ? window.fridayDesktop : null);
      if (bridge?.isDesktop && typeof bridge.updateSettings === 'function') {
        try {
          const syncRes = await bridge.updateSettings({
            globalPttShortcut: nextSettings.globalPttShortcut,
            pttMode: nextSettings.pttMode,
            closeToTray: nextSettings.closeToTray,
            startMinimized: nextSettings.startMinimized
          });
          if (syncRes?.shortcutStatus) {
            set({ shortcutStatus: syncRes.shortcutStatus });
          }
        } catch {
          // Ignore desktop sync error when offline/testing
        }
      }
      get()._syncDesktopVoiceState();
      return nextSettings;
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
      const nextSettings = { ...DEFAULT_VOICE_SETTINGS, ...payload.data.settings };
      set({ voiceSettings: nextSettings });
      const { _client, _turnDetector, _playback } = get();
      if (_client) _client.updateConfig(nextSettings);
      if (_turnDetector) _turnDetector.updateOptions(nextSettings);
      if (
        updates.preferredOutputDeviceId !== undefined
        && _playback?.audioContext
        && typeof _playback.audioContext.setSinkId === 'function'
      ) {
        try {
          await _playback.audioContext.setSinkId(nextSettings.preferredOutputDeviceId || '');
        } catch {
          // Keep current audio sink if browser restricts dynamic switch
        }
      }

      const bridge = get()._desktopBridge || (typeof window !== 'undefined' ? window.fridayDesktop : null);
      const desktopFields = {};
      for (const key of ['globalPttShortcut', 'pttMode', 'closeToTray', 'startMinimized']) {
        if (updates[key] !== undefined) desktopFields[key] = nextSettings[key];
      }
      if (bridge?.isDesktop && Object.keys(desktopFields).length > 0 && typeof bridge.updateSettings === 'function') {
        try {
          const syncRes = await bridge.updateSettings(desktopFields);
          if (syncRes?.shortcutStatus) {
            set({ shortcutStatus: syncRes.shortcutStatus });
          }
        } catch {
          // Ignore desktop settings bridge error
        }
      }

      get()._syncDesktopVoiceState();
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
      onDeviceFallback: (info) => {
        set({
          deviceFallbackNotice: info?.reason || 'Selected microphone unavailable; fell back to system default.',
          voiceSettings: { ...get().voiceSettings, preferredInputDeviceId: null }
        });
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
        get()._syncDesktopVoiceState();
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
          get()._syncDesktopVoiceState();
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
    get()._syncDesktopVoiceState();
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
      isPttActive: false,
      voiceState: VOICE_STATES.IDLE
    });
    get()._syncDesktopVoiceState();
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
      isPttActive: activationMode === 'ptt',
      audioProcessingStatus: _capture.getAudioProcessingStatus?.() || null
    });
    get()._syncDesktopVoiceState();
    return turnId;
  },

  stopMicrophoneTurn: async ({ speakText = null } = {}) => {
    const { _capture, _client } = get();
    if (_capture) await _capture.stop();
    set({ isCapturingAudio: false, isPttActive: false });
    get()._syncDesktopVoiceState();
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

  startPttCapture: async ({
    conversationId = null,
    createSocket = null,
    captureManager = null,
    playbackScheduler = null
  } = {}) => {
    const cur = get();
    if (cur.isPttActive || (cur.isCapturingAudio && !cur.isContinuousModeActive)) {
      return cur.activeTurnId;
    }
    if (cur.isContinuousModeActive) {
      await cur.stopContinuousVoice();
    }
    if (!get()._client || (conversationId && conversationId !== get().activeConversationId)) {
      await get().connectVoiceSession({
        conversationId: conversationId ?? get().activeConversationId,
        createSocket,
        captureManager,
        playbackScheduler
      });
    }
    if (get().voiceState === VOICE_STATES.SPEAKING || get().isPlayingAudio) {
      get().interruptVoice();
    }
    return get().startMicrophoneTurn({ activationMode: 'ptt' });
  },

  stopPttCapture: async () => {
    const cur = get();
    if (!cur.isPttActive && !cur.isCapturingAudio) return false;
    return cur.stopMicrophoneTurn();
  },

  togglePttCapture: async (options = {}) => {
    const cur = get();
    if (cur.isPttActive || (cur.isCapturingAudio && !cur.isContinuousModeActive)) {
      return cur.stopPttCapture();
    }
    return cur.startPttCapture(options);
  },

  handleDesktopPttEvent: async (evt, options = {}) => {
    if (!evt || typeof evt.action !== 'string') return false;
    if (evt.action === 'start') {
      return get().startPttCapture(options);
    }
    if (evt.action === 'stop') {
      return get().stopPttCapture();
    }
    if (evt.action === 'toggle') {
      return get().togglePttCapture(options);
    }
    return false;
  },

  unbindDesktopBridge: () => {
    const unsubs = get()._desktopUnsubscribers || [];
    for (const fn of unsubs) {
      try { fn(); } catch { /* ignore */ }
    }
    set({ _desktopUnsubscribers: [], _desktopBridge: null });
  },

  bindDesktopBridge: ({ bridge = null, getActiveConversationId = () => get().activeConversationId } = {}) => {
    const resolvedBridge = bridge || (typeof window !== 'undefined' ? window.fridayDesktop : null);
    if (!resolvedBridge || !resolvedBridge.isDesktop) return false;

    get().unbindDesktopBridge();

    const unsubscribers = [];
    if (typeof resolvedBridge.onPttEvent === 'function') {
      unsubscribers.push(
        resolvedBridge.onPttEvent((evt) => {
          get().handleDesktopPttEvent(evt, { conversationId: getActiveConversationId() });
        })
      );
    }
    if (typeof resolvedBridge.onTrayCommand === 'function') {
      unsubscribers.push(
        resolvedBridge.onTrayCommand(async (cmd) => {
          if (!cmd || typeof cmd.action !== 'string') return;
          if (cmd.action === 'start-voice') {
            await get().startContinuousVoice({ conversationId: getActiveConversationId() });
          } else if (cmd.action === 'stop-voice') {
            if (get().isContinuousModeActive) {
              await get().stopContinuousVoice();
            } else if (get().isPttActive || get().isCapturingAudio) {
              await get().stopPttCapture();
            } else {
              await get().disconnectVoiceSession();
            }
          } else if (cmd.action === 'toggle-ptt' && cmd.pttMode) {
            set({
              voiceSettings: { ...get().voiceSettings, pttMode: cmd.pttMode }
            });
            get()._syncDesktopVoiceState(resolvedBridge);
          }
        })
      );
    }
    if (typeof resolvedBridge.onShortcutStatus === 'function') {
      unsubscribers.push(
        resolvedBridge.onShortcutStatus((status) => {
          set({ shortcutStatus: status });
        })
      );
    }
    if (typeof resolvedBridge.onBeforeQuit === 'function') {
      unsubscribers.push(
        resolvedBridge.onBeforeQuit(async () => {
          try {
            await get().disconnectVoiceSession();
          } finally {
            resolvedBridge.ackQuitCleanup?.();
          }
        })
      );
    }

    set({
      isDesktopApp: true,
      _desktopBridge: resolvedBridge,
      _desktopUnsubscribers: unsubscribers
    });

    if (typeof resolvedBridge.getInfo === 'function') {
      resolvedBridge.getInfo().then((info) => {
        if (info) {
          set({
            desktopInfo: info,
            shortcutStatus: info.shortcutStatus || get().shortcutStatus
          });
        }
      }).catch(() => {});
    }

    get()._syncDesktopVoiceState(resolvedBridge);
    return true;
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
      isPttActive: false,
      isPlayingAudio: false,
      isConnected: false,
      sessionId: null,
      activeTurnId: 0,
      voiceState: VOICE_STATES.IDLE
    });
    get()._syncDesktopVoiceState();
  },

  resetVoiceStore: () => {
    const { _client, _capture, _playback, _vad, _turnDetector, _deviceWatchUnsubscribe } = get();
    get().unbindDesktopBridge();
    if (typeof _deviceWatchUnsubscribe === 'function') _deviceWatchUnsubscribe();
    if (_vad) _vad.destroy();
    if (_turnDetector) _turnDetector.reset();
    if (_capture) _capture.stop();
    if (_playback) _playback.destroy();
    if (_client) _client.disconnect();
    set({ ...INITIAL_VOICE_STATE });
  }
}));
