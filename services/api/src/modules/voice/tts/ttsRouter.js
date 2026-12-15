import { providerKeyService } from '../../secrets/providerKey.service.js';
import { ElevenLabsTtsProvider } from './elevenlabsTts.adapter.js';
import { AzureTtsProvider } from './azureTts.adapter.js';

export class TtsRouter {
  constructor({ providers = null } = {}) {
    this.providers = providers || {
      elevenlabs: new ElevenLabsTtsProvider(),
      azure: new AzureTtsProvider()
    };
  }

  async resolveCredentials(providerId, userId, voiceId = null) {
    if (providerId === 'elevenlabs') {
      const res = await providerKeyService.resolveActiveKey({ userId, provider: 'elevenlabs' });
      return {
        apiKey: res.key,
        voiceId: voiceId || process.env.ELEVENLABS_FEMALE_VOICE_ID || null
      };
    }
    if (providerId === 'azure') {
      const res = await providerKeyService.resolveActiveKey({ userId, provider: 'azure_speech' });
      return {
        apiKey: res.key,
        region: process.env.AZURE_SPEECH_REGION || '',
        voiceId: voiceId || process.env.AZURE_TTS_FEMALE_VOICE || 'en-US-AvaMultilingualNeural'
      };
    }
    return { apiKey: null };
  }

  /**
   * Streams synthesized female audio chunks using preferred TTS provider with fallback BEFORE
   * the first audio byte is emitted. Once streaming begins, interruptions abort immediately.
   */
  async *synthesizeTurnStream({
    userId,
    preferredProvider = 'elevenlabs',
    voiceId = null,
    text,
    language = 'en',
    speakingSpeed = 1.0,
    signal = null
  }) {
    const order = preferredProvider === 'azure' ? ['azure', 'elevenlabs'] : ['elevenlabs', 'azure'];
    let lastError = null;

    for (const candidateId of order) {
      if (signal?.aborted) return;
      const adapter = this.providers[candidateId];
      if (!adapter) continue;

      let yieldedAny = false;
      try {
        const creds = await this.resolveCredentials(candidateId, userId, candidateId === preferredProvider ? voiceId : null);
        for await (const frame of adapter.synthesizeStream({
          ...creds,
          text,
          language,
          speakingSpeed,
          signal
        })) {
          yieldedAny = true;
          yield frame;
        }
        return;
      } catch (err) {
        if (signal?.aborted) return;
        if (yieldedAny) throw err; // Never splice mid-utterance from a different provider
        lastError = err;
      }
    }

    throw lastError || Object.assign(new Error('No streaming TTS provider is configured or available.'), {
      statusCode: 503,
      errorCode: 'TTS_PROVIDER_NOT_CONFIGURED'
    });
  }
}

export const ttsRouter = new TtsRouter();
