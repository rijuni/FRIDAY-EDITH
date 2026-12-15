/**
 * Abstract streaming Speech-to-Text provider contract.
 * Implementations must never expose credentials or persist raw audio.
 */
export class BaseSttProvider {
  constructor({ id, label }) {
    this.id = id;
    this.label = label;
  }

  /**
   * @param {{ apiKey: string, region?: string }} config
   */
  validateConfig(config) {
    if (!config?.apiKey || typeof config.apiKey !== 'string' || config.apiKey.trim().length < 8) {
      const err = new Error(`Missing or invalid API credentials for STT provider '${this.id}'.`);
      err.statusCode = 400;
      err.errorCode = 'STT_PROVIDER_NOT_CONFIGURED';
      throw err;
    }
  }

  /**
   * Opens a real-time STT stream for a single turn.
   * Must return `{ pushAudio(pcmBuffer), finish(), close() }`.
   */
  async createStream(_options) {
    throw new Error('createStream() must be implemented by concrete STT provider');
  }
}
