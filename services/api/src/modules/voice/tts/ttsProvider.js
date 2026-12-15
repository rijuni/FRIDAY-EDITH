/**
 * Abstract streaming Text-to-Speech provider contract (Female Bilingual Voice).
 * Implementations must stream audio frames incrementally and obey AbortSignal cancellation.
 */
export class BaseTtsProvider {
  constructor({ id, label }) {
    this.id = id;
    this.label = label;
  }

  validateConfig(config) {
    if (!config?.apiKey || typeof config.apiKey !== 'string' || config.apiKey.trim().length < 8) {
      const err = new Error(`Missing or invalid API credentials for TTS provider '${this.id}'.`);
      err.statusCode = 400;
      err.errorCode = 'TTS_PROVIDER_NOT_CONFIGURED';
      throw err;
    }
  }

  /**
   * Async iterable yielding `{ chunk: Buffer, mimeType: string, sampleRate: number }`.
   */
  async *synthesizeStream(_options) {
    throw new Error('synthesizeStream() must be implemented by concrete TTS provider');
  }
}
