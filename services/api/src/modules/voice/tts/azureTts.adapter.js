import { validateOutboundUrl } from '../../../security/ssrf.js';
import { BaseTtsProvider } from './ttsProvider.js';

const AZURE_REGION_RE = /^[a-z0-9-]{2,32}$/;

function escapeXml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildSsml({ text, voiceName, language, speakingSpeed }) {
  const safeRatePct = `${Math.round((Math.min(1.5, Math.max(0.75, Number(speakingSpeed) || 1.0)) - 1.0) * 100)}%`;
  const escapedText = escapeXml(text);
  const innerContent = language === 'hi' || /[\u0900-\u097F]/.test(text)
    ? `<lang xml:lang="hi-IN">${escapedText}</lang>`
    : escapedText;

  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">`
    + `<voice name="${escapeXml(voiceName)}">`
    + `<prosody rate="${safeRatePct}">${innerContent}</prosody>`
    + `</voice>`
    + `</speak>`
  );
}

export class AzureTtsProvider extends BaseTtsProvider {
  constructor(fetchImpl = null) {
    super({ id: 'azure', label: 'Azure AvaMultilingualNeural (Female)' });
    this.fetchImpl = fetchImpl || globalThis.fetch;
  }

  validateConfig(config) {
    super.validateConfig(config);
    const region = String(config?.region || '').trim().toLowerCase();
    if (!AZURE_REGION_RE.test(region)) {
      const err = new Error('Azure Speech region must be configured (e.g. centralindia, eastus).');
      err.statusCode = 400;
      err.errorCode = 'TTS_PROVIDER_NOT_CONFIGURED';
      throw err;
    }
    const voiceName = String(
      config?.voiceId || process.env.AZURE_TTS_FEMALE_VOICE || 'en-US-AvaMultilingualNeural'
    ).trim();
    return { region, voiceName };
  }

  async *synthesizeStream({
    apiKey,
    region = process.env.AZURE_SPEECH_REGION,
    voiceId = null,
    text,
    language = 'en',
    speakingSpeed = 1.0,
    signal = null
  }) {
    const { region: cleanRegion, voiceName } = this.validateConfig({ apiKey, region, voiceId });
    const cleanText = String(text || '').trim();
    if (!cleanText) return;

    const url = `https://${cleanRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
    validateOutboundUrl(url, ['tts.speech.microsoft.com']);

    const ssml = buildSsml({ text: cleanText, voiceName, language, speakingSpeed });

    const response = await this.fetchImpl(url, {
      method: 'POST',
      signal,
      headers: {
        'Ocp-Apim-Subscription-Key': apiKey.trim(),
        'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'raw-16khz-16bit-mono-pcm',
        'User-Agent': 'FridayVoice-V1/2.1'
      },
      body: ssml
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      const status = response.status;
      const err = new Error(`Azure TTS error (${status}): ${errText.slice(0, 180) || response.statusText}`);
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
        if (buf.length % 2 === 1) {
          carryByte = buf[buf.length - 1];
          buf = buf.subarray(0, buf.length - 1);
        }
        if (buf.length > 0 && !signal?.aborted) {
          yield {
            chunk: buf,
            mimeType: 'audio/pcm',
            sampleRate: 16000,
            voiceId: voiceName,
            provider: this.id
          };
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
}
