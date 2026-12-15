import { validateOutboundUrl } from '../../../security/ssrf.js';
import { BaseTtsProvider } from './ttsProvider.js';

function clampElevenLabsSpeed(speed) {
  const numeric = Number(speed);
  if (!Number.isFinite(numeric)) return 1.0;
  return Math.min(1.2, Math.max(0.75, numeric));
}

export class ElevenLabsTtsProvider extends BaseTtsProvider {
  constructor(fetchImpl = null) {
    super({ id: 'elevenlabs', label: 'ElevenLabs Flash v2.5 (Female)' });
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  validateConfig(config) {
    super.validateConfig(config);
    const voiceId = String(config?.voiceId || process.env.ELEVENLABS_FEMALE_VOICE_ID || '').trim();
    if (!voiceId) {
      const err = new Error(
        'ElevenLabs female voice ID is not configured (set ELEVENLABS_FEMALE_VOICE_ID or user voiceId).'
      );
      err.statusCode = 400;
      err.errorCode = 'TTS_VOICE_ID_REQUIRED';
      throw err;
    }
    return voiceId;
  }

  async *synthesizeStream({
    apiKey,
    voiceId,
    text,
    language = 'en',
    speakingSpeed = 1.0,
    signal = null
  }) {
    const cleanVoiceId = this.validateConfig({ apiKey, voiceId });
    const cleanText = String(text || '').trim();
    if (!cleanText) return;

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(cleanVoiceId)}/stream?output_format=pcm_16000&optimize_streaming_latency=3`;
    validateOutboundUrl(url, ['api.elevenlabs.io']);

    const response = await this.fetchImpl(url, {
      method: 'POST',
      signal,
      headers: {
        'xi-api-key': apiKey.trim(),
        'Content-Type': 'application/json',
        Accept: 'audio/pcm'
      },
      body: JSON.stringify({
        text: cleanText,
        model_id: 'eleven_flash_v2_5',
        ...(language === 'hi' || language === 'en' ? { language_code: language } : {}),
        voice_settings: {
          stability: 0.45,
          similarity_boost: 0.78,
          style: 0.2,
          use_speaker_boost: true,
          speed: clampElevenLabsSpeed(speakingSpeed)
        }
      })
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const status = response.status;
      const err = new Error(`ElevenLabs TTS error (${status}): ${errText.slice(0, 180) || response.statusText}`);
      err.statusCode = status >= 500 ? 502 : status;
      err.errorCode = status === 401 || status === 403 ? 'TTS_AUTH_FAILED' : 'TTS_PROVIDER_UNAVAILABLE';
      throw err;
    }

    if (!response.body) return;
    const reader = response.body.getReader();
    let carryByte = null;

    try {
      while (true) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;

        let buf = Buffer.from(value);
        if (carryByte !== null) {
          buf = Buffer.concat([Buffer.from([carryByte]), buf]);
          carryByte = null;
        }
        // Keep Int16 PCM 2-byte sample alignment intact cleanly across chunk boundaries
        if (buf.length % 2 === 1) {
          carryByte = buf[buf.length - 1];
          buf = buf.subarray(0, buf.length - 1);
        }
        if (buf.length > 0 && !signal?.aborted) {
          yield {
            chunk: buf,
            mimeType: 'audio/pcm',
            sampleRate: 16000,
            voiceId: cleanVoiceId,
            provider: this.id
          };
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
}
