import { providerKeyService } from '../../secrets/providerKey.service.js';
import { DeepgramSttProvider } from './deepgramStt.adapter.js';
import { AzureSttProvider } from './azureStt.adapter.js';

export class SttRouter {
  constructor({ providers = null } = {}) {
    this.providers = providers || {
      deepgram: new DeepgramSttProvider(),
      azure: new AzureSttProvider()
    };
  }

  async resolveCredentials(providerId, userId) {
    if (providerId === 'deepgram') {
      const res = await providerKeyService.resolveActiveKey({ userId, provider: 'deepgram' });
      return { apiKey: res.key };
    }
    if (providerId === 'azure') {
      const res = await providerKeyService.resolveActiveKey({ userId, provider: 'azure_speech' });
      return {
        apiKey: res.key,
        region: process.env.AZURE_SPEECH_REGION || ''
      };
    }
    return { apiKey: null };
  }

  /**
   * Opens a streaming STT session using the configured provider, falling back cleanly
   * BEFORE the stream accepts active speech if the primary provider is unconfigured or unavailable.
   * Never silently switches providers mid-stream after speech transcription has started.
   */
  async openTurnStream({
    userId,
    preferredProvider = 'deepgram',
    languageMode = 'auto',
    sampleRate = 16000,
    signal = null,
    onTranscript = () => {},
    onError = () => {},
    onClose = () => {}
  }) {
    const order = preferredProvider === 'azure' ? ['azure', 'deepgram'] : ['deepgram', 'azure'];
    let lastError = null;

    for (const candidateId of order) {
      const adapter = this.providers[candidateId];
      if (!adapter) continue;
      try {
        const creds = await this.resolveCredentials(candidateId, userId);
        adapter.validateConfig(creds);
        const stream = await adapter.createStream({
          ...creds,
          languageMode,
          sampleRate,
          signal,
          onTranscript,
          onError,
          onClose
        });
        return stream;
      } catch (err) {
        lastError = err;
      }
    }

    throw lastError || Object.assign(new Error('No streaming STT provider is configured or available.'), {
      statusCode: 503,
      errorCode: 'STT_PROVIDER_NOT_CONFIGURED'
    });
  }
}

export const sttRouter = new SttRouter();
