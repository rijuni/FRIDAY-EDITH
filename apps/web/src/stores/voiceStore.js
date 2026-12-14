import { create } from 'zustand';
import {
  DEFAULT_VOICE_SETTINGS,
  VOICE_SERVER_EVENTS,
  VOICE_STATES,
  VoiceSessionClient
} from '@friday-edith/voice-core';
import { apiFetch, safeParseJson } from '../lib/apiClient.js';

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
  voiceError: null,
  _client: null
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
      const client = get()._client;
      if (client) client.updateConfig(nextSettings);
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

  connectVoiceSession: async ({ conversationId = null, createSocket = null } = {}) => {
    const existing = get()._client;
    if (existing) existing.disconnect();

    const wsUrl = resolveVoiceWsUrl(conversationId);
    const client = new VoiceSessionClient({
      url: wsUrl,
      createSocket,
      onStateChange: (nextState, meta = {}) => {
        set({
          voiceState: nextState,
          ...(meta.error ? { voiceError: meta.error } : {})
        });
      },
      onEvent: (msg) => {
        if (msg.type === VOICE_SERVER_EVENTS.SESSION_READY) {
          set({
            isConnected: true,
            sessionId: msg.sessionId || null,
            activeConversationId: msg.conversationId || conversationId,
            ...(msg.settings ? { voiceSettings: msg.settings } : {}),
            voiceError: null
          });
        } else if (msg.type === VOICE_SERVER_EVENTS.STT_PARTIAL) {
          set({ partialTranscript: msg.text || '' });
        } else if (msg.type === VOICE_SERVER_EVENTS.STT_FINAL) {
          set({ finalTranscript: msg.text || '', partialTranscript: '' });
        } else if (msg.type === VOICE_SERVER_EVENTS.ASSISTANT_TEXT) {
          set({ assistantTranscript: msg.text || '' });
        } else if (msg.type === VOICE_SERVER_EVENTS.ERROR) {
          set({ voiceError: msg.message || 'Voice session encountered an error.' });
        }
      }
    });

    client.connect();
    set({ _client: client, activeConversationId: conversationId, voiceError: null });
    return client;
  },

  startVoiceTurn: ({ activationMode = 'ptt' } = {}) => {
    const { _client, voiceSettings } = get();
    if (!_client) return 0;
    const turnId = _client.startTurn({
      activationMode,
      languageMode: voiceSettings.languageMode || 'auto'
    });
    set({
      activeTurnId: turnId,
      partialTranscript: '',
      finalTranscript: '',
      assistantTranscript: '',
      voiceError: null
    });
    return turnId;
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
    const client = get()._client;
    if (!client) return 0;
    return client.interrupt();
  },

  disconnectVoiceSession: () => {
    const client = get()._client;
    if (client) client.disconnect();
    set({
      _client: null,
      isConnected: false,
      sessionId: null,
      activeTurnId: 0,
      voiceState: VOICE_STATES.IDLE
    });
  },

  resetVoiceStore: () => {
    const client = get()._client;
    if (client) client.disconnect();
    set({ ...INITIAL_VOICE_STATE });
  }
}));
