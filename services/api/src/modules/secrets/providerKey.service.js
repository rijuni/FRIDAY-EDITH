import { config } from '../../config/index.js';
import { prisma } from '../../repositories/prisma.js';
import { encryptSecret, decryptSecret, maskSecret } from '../../security/crypto.js';
import { safeFetch } from '../../security/ssrf.js';
import { auditService } from '../audit/audit.service.js';

export const SUPPORTED_PROVIDERS = [
  'anthropic',
  'gemini',
  'openai',
  'custom',
  'deepgram',
  'elevenlabs',
  'azure_speech'
];

const AZURE_REGION_RE = /^[a-z0-9-]{2,32}$/;

async function validateVoiceProviderKey(provider, apiKey) {
  try {
    if (provider === 'deepgram') {
      const resp = await safeFetch('https://api.deepgram.com/v1/projects', {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Token ${apiKey}` }
      }, ['api.deepgram.com']);
      if (resp.ok) return { valid: true, provider, errorCode: null, message: 'Deepgram credentials verified.' };
      return {
        valid: false,
        provider,
        errorCode: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNAVAILABLE',
        message: 'Deepgram API rejected credentials.'
      };
    }

    if (provider === 'elevenlabs') {
      const resp = await safeFetch('https://api.elevenlabs.io/v1/user', {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
        headers: { 'xi-api-key': apiKey }
      }, ['api.elevenlabs.io']);
      if (resp.ok) return { valid: true, provider, errorCode: null, message: 'ElevenLabs credentials verified.' };
      return {
        valid: false,
        provider,
        errorCode: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNAVAILABLE',
        message: 'ElevenLabs API rejected credentials.'
      };
    }

    if (provider === 'azure_speech') {
      const region = String(process.env.AZURE_SPEECH_REGION || '').trim().toLowerCase();
      if (!AZURE_REGION_RE.test(region)) {
        return { valid: false, provider, errorCode: 'PROVIDER_NOT_CONFIGURED', message: 'AZURE_SPEECH_REGION is not configured.' };
      }
      const resp = await safeFetch(`https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`, {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { 'Ocp-Apim-Subscription-Key': apiKey }
      }, ['api.cognitive.microsoft.com']);
      if (resp.ok) return { valid: true, provider, errorCode: null, message: 'Azure Speech credentials verified.' };
      return {
        valid: false,
        provider,
        errorCode: resp.status === 401 || resp.status === 403 ? 'PROVIDER_AUTH_FAILED' : 'PROVIDER_UNAVAILABLE',
        message: 'Azure Speech rejected subscription key.'
      };
    }
  } catch (err) {
    return {
      valid: false,
      provider,
      errorCode: 'PROVIDER_UNAVAILABLE',
      message: err?.message || `Unable to reach ${provider} verification endpoint.`
    };
  }
  return null;
}

export class ProviderKeyService {
  /**
   * Sets or updates an encrypted provider key for a user.
   * If isDefault is true, unsets isDefault on any other keys for this user.
   */
  async setProviderKey({ userId, provider, apiKey, isDefault = false, ip = null }) {
    if (!userId || typeof userId !== 'string') {
      const err = new Error('User ID is required');
      err.statusCode = 400;
      throw err;
    }

    const normalizedProvider = String(provider || '').trim().toLowerCase();
    if (!SUPPORTED_PROVIDERS.includes(normalizedProvider)) {
      const err = new Error(`Unsupported provider: ${provider}. Supported providers: ${SUPPORTED_PROVIDERS.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }

    const trimmedKey = String(apiKey || '').trim();
    if (!trimmedKey || trimmedKey.length < 8 || trimmedKey.length > 500) {
      const err = new Error('API key must be between 8 and 500 characters');
      err.statusCode = 400;
      throw err;
    }

    const encryptedKey = encryptSecret(trimmedKey);

    const record = await prisma.$transaction(async (tx) => {
      if (isDefault) {
        await tx.providerKey.updateMany({
          where: { userId },
          data: { isDefault: false }
        });
      }

      return tx.providerKey.upsert({
        where: {
          userId_provider: {
            userId,
            provider: normalizedProvider
          }
        },
        update: {
          encryptedKey,
          isDefault: Boolean(isDefault)
        },
        create: {
          userId,
          provider: normalizedProvider,
          encryptedKey,
          isDefault: Boolean(isDefault)
        }
      });
    });

    await auditService.logEvent({
      action: 'PROVIDER_KEY_SAVED',
      userId,
      resourceType: 'PROVIDER_KEY',
      resourceId: normalizedProvider,
      details: {
        provider: normalizedProvider,
        isDefault: record.isDefault,
        maskedKey: maskSecret(trimmedKey)
      },
      ip
    });

    return {
      id: record.id,
      provider: record.provider,
      isDefault: record.isDefault,
      createdAt: record.createdAt,
      maskedKey: maskSecret(trimmedKey)
    };
  }

  /**
   * Retrieves and decrypts the provider key for the given user.
   * Returns null if key does not exist.
   */
  async getDecryptedKey({ userId, provider }) {
    if (!userId || !provider) return null;
    const normalizedProvider = String(provider).trim().toLowerCase();

    const record = await prisma.providerKey.findUnique({
      where: {
        userId_provider: {
          userId,
          provider: normalizedProvider
        }
      }
    });

    if (!record || !record.encryptedKey) return null;

    try {
      return decryptSecret(record.encryptedKey);
    } catch (err) {
      // Key may have been stored with outdated key or corrupted
      const error = new Error(`Failed to decrypt provider key for ${normalizedProvider}: ${err.message}`);
      error.statusCode = 500;
      throw error;
    }
  }

  /**
   * Lists all provider keys stored by a user, returning masked representations.
   * Never leaks raw decrypted keys.
   */
  async listUserKeys({ userId }) {
    if (!userId) return [];

    const records = await prisma.providerKey.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }]
    });

    return records.map((r) => {
      let maskedKey = '********';
      try {
        const decrypted = decryptSecret(r.encryptedKey);
        maskedKey = maskSecret(decrypted);
      } catch {
        maskedKey = '[decryption error]';
      }

      return {
        id: r.id,
        provider: r.provider,
        isDefault: r.isDefault,
        createdAt: r.createdAt,
        maskedKey
      };
    });
  }

  /**
   * Deletes a provider key for a user.
   */
  async deleteProviderKey({ userId, provider, ip = null }) {
    if (!userId || !provider) {
      const err = new Error('User ID and provider are required');
      err.statusCode = 400;
      throw err;
    }

    const normalizedProvider = String(provider).trim().toLowerCase();

    const existing = await prisma.providerKey.findUnique({
      where: {
        userId_provider: {
          userId,
          provider: normalizedProvider
        }
      }
    });

    if (!existing) {
      const err = new Error(`Provider key for ${normalizedProvider} not found`);
      err.statusCode = 404;
      throw err;
    }

    await prisma.providerKey.delete({
      where: {
        userId_provider: {
          userId,
          provider: normalizedProvider
        }
      }
    });

    await auditService.logEvent({
      action: 'PROVIDER_KEY_DELETED',
      userId,
      resourceType: 'PROVIDER_KEY',
      resourceId: normalizedProvider,
      details: { provider: normalizedProvider },
      ip
    });

    return { success: true, provider: normalizedProvider };
  }

  /**
   * Marks an already-stored vaulted key as the user's default provider.
   */
  async setDefaultProvider({ userId, provider, ip = null }) {
    if (!userId || !provider) {
      const err = new Error('User ID and provider are required');
      err.statusCode = 400;
      throw err;
    }

    const normalizedProvider = String(provider).trim().toLowerCase();
    const existing = await prisma.providerKey.findUnique({
      where: {
        userId_provider: {
          userId,
          provider: normalizedProvider
        }
      }
    });

    if (!existing) {
      const err = new Error(`Provider key for ${normalizedProvider} not found`);
      err.statusCode = 404;
      throw err;
    }

    const updated = await prisma.$transaction(async (tx) => {
      await tx.providerKey.updateMany({
        where: { userId },
        data: { isDefault: false }
      });

      return tx.providerKey.update({
        where: {
          userId_provider: {
            userId,
            provider: normalizedProvider
          }
        },
        data: { isDefault: true }
      });
    });

    await auditService.logEvent({
      action: 'PROVIDER_DEFAULT_UPDATED',
      userId,
      resourceType: 'PROVIDER_KEY',
      resourceId: normalizedProvider,
      details: { provider: normalizedProvider, isDefault: true },
      ip
    });

    return {
      id: updated.id,
      provider: updated.provider,
      isDefault: updated.isDefault,
      createdAt: updated.createdAt
    };
  }

  /**
   * Validates either a freshly submitted API key or the user's stored vaulted key
   * against the upstream provider via the private Friday AI gateway.
   * Never returns or logs raw secrets.
   */
  async validateProviderCredential({ userId, provider, apiKey = null, ip = null }) {
    const normalizedProvider = String(provider || '').trim().toLowerCase();
    if (!SUPPORTED_PROVIDERS.includes(normalizedProvider)) {
      const err = new Error(`Unsupported provider: ${provider}`);
      err.statusCode = 400;
      throw err;
    }

    let keyToValidate = apiKey ? String(apiKey).trim() : null;
    if (!keyToValidate && userId) {
      const resolved = await this.resolveActiveKey({ userId, provider: normalizedProvider });
      keyToValidate = resolved.key;
    }

    if (!keyToValidate) {
      return {
        valid: false,
        provider: normalizedProvider,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        message: `No API key configured for ${normalizedProvider}.`
      };
    }

    let validation;
    if (['deepgram', 'elevenlabs', 'azure_speech'].includes(normalizedProvider)) {
      validation = await validateVoiceProviderKey(normalizedProvider, keyToValidate);
    } else {
      const aiUrl = process.env.FRIDAY_AI_SERVICE_URL || config.FRIDAY_AI_SERVICE_URL;
      try {
        const resp = await fetch(`${aiUrl}/v1/chat/validate-key`, {
          method: 'POST',
          signal: AbortSignal.timeout(Math.min(config.AI_REQUEST_TIMEOUT_MS, 15000)),
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Service-Token': config.INTERNAL_SERVICE_SECRET,
            'X-User-Id': userId || 'system'
          },
          body: JSON.stringify({ provider: normalizedProvider, api_key: keyToValidate })
        });
        const payload = await resp.json().catch(() => null);
        validation = payload?.data || {
          valid: false,
          provider: normalizedProvider,
          errorCode: 'AI_UPSTREAM_ERROR',
          message: 'Unable to validate credentials with AI service.'
        };
      } catch {
        validation = {
          valid: false,
          provider: normalizedProvider,
          errorCode: 'AI_SERVICE_UNAVAILABLE',
          message: 'F.R.I.D.A.Y. AI service is unreachable for credential verification.'
        };
      }
    }

    if (userId) {
      await auditService.logEvent({
        action: 'PROVIDER_KEY_VALIDATED',
        userId,
        resourceType: 'PROVIDER_KEY',
        resourceId: normalizedProvider,
        status: validation.valid ? 'SUCCESS' : 'FAILURE',
        details: {
          provider: normalizedProvider,
          valid: Boolean(validation.valid),
          errorCode: validation.errorCode || null
        },
        ip
      });
    }

    return validation;
  }

  /**
   * Resolves the active key for a user and provider.
   * Priority:
   * 1. User-specific vaulted key
   * 2. Server-side environment variable fallback
   */
  async resolveActiveKey({ userId, provider }) {
    const normalizedProvider = String(provider || '').trim().toLowerCase();

    // 1. Check user vault
    if (userId) {
      const userKey = await this.getDecryptedKey({ userId, provider: normalizedProvider });
      if (userKey) {
        return {
          key: userKey,
          source: 'user_vault',
          provider: normalizedProvider
        };
      }
    }

    // 2. Check environment variable
    let envKey = null;
    if (normalizedProvider === 'anthropic') {
      envKey = process.env.ANTHROPIC_API_KEY || null;
    } else if (normalizedProvider === 'gemini') {
      envKey = process.env.GEMINI_API_KEY || null;
    } else if (normalizedProvider === 'openai') {
      envKey = process.env.OPENAI_API_KEY || null;
    } else if (normalizedProvider === 'deepgram') {
      envKey = process.env.DEEPGRAM_API_KEY || null;
    } else if (normalizedProvider === 'elevenlabs') {
      envKey = process.env.ELEVENLABS_API_KEY || null;
    } else if (normalizedProvider === 'azure_speech') {
      envKey = process.env.AZURE_SPEECH_KEY || null;
    }

    if (envKey) {
      return {
        key: envKey,
        source: 'server_env',
        provider: normalizedProvider
      };
    }

    return {
      key: null,
      source: 'none',
      provider: normalizedProvider
    };
  }
}

export const providerKeyService = new ProviderKeyService();
