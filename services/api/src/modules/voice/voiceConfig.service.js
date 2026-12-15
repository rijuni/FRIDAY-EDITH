import { DEFAULT_VOICE_SETTINGS } from '@friday-edith/voice-core';
import { prisma } from '../../repositories/prisma.js';
import { auditService } from '../audit/audit.service.js';
import { providerKeyService } from '../secrets/providerKey.service.js';

function serializeVoiceSettings(row) {
  if (!row) {
    return {
      ...DEFAULT_VOICE_SETTINGS,
      userId: null,
      updatedAt: null
    };
  }
  return {
    userId: row.userId,
    languageMode: row.languageMode || DEFAULT_VOICE_SETTINGS.languageMode,
    sttProvider: row.sttProvider || DEFAULT_VOICE_SETTINGS.sttProvider,
    ttsProvider: row.ttsProvider || DEFAULT_VOICE_SETTINGS.ttsProvider,
    voiceId: row.voiceId ?? DEFAULT_VOICE_SETTINGS.voiceId,
    speakingSpeed: typeof row.speakingSpeed === 'number' ? row.speakingSpeed : DEFAULT_VOICE_SETTINGS.speakingSpeed,
    wakeWordEnabled: Boolean(row.wakeWordEnabled),
    wakeWordSensitivity: typeof row.wakeWordSensitivity === 'number' ? row.wakeWordSensitivity : DEFAULT_VOICE_SETTINGS.wakeWordSensitivity,
    pttMode: row.pttMode || DEFAULT_VOICE_SETTINGS.pttMode,
    preferredInputDeviceId: row.preferredInputDeviceId || null,
    preferredOutputDeviceId: row.preferredOutputDeviceId || null,
    updatedAt: row.updatedAt
  };
}

export async function getUserVoiceSettings(userId) {
  const row = await prisma.userVoiceSetting.findUnique({ where: { userId } });
  const serialized = serializeVoiceSettings(row);
  serialized.userId = userId;
  return serialized;
}

export async function upsertUserVoiceSettings({ userId, updates, ip = null }) {
  const data = {};
  if (updates.languageMode !== undefined) data.languageMode = updates.languageMode;
  if (updates.sttProvider !== undefined) data.sttProvider = updates.sttProvider;
  if (updates.ttsProvider !== undefined) data.ttsProvider = updates.ttsProvider;
  if (updates.voiceId !== undefined) data.voiceId = updates.voiceId || null;
  if (updates.speakingSpeed !== undefined) data.speakingSpeed = updates.speakingSpeed;
  if (updates.wakeWordEnabled !== undefined) data.wakeWordEnabled = Boolean(updates.wakeWordEnabled);
  if (updates.wakeWordSensitivity !== undefined) data.wakeWordSensitivity = updates.wakeWordSensitivity;
  if (updates.pttMode !== undefined) data.pttMode = updates.pttMode;
  if (updates.preferredInputDeviceId !== undefined) data.preferredInputDeviceId = updates.preferredInputDeviceId || null;
  if (updates.preferredOutputDeviceId !== undefined) data.preferredOutputDeviceId = updates.preferredOutputDeviceId || null;

  const updated = await prisma.userVoiceSetting.upsert({
    where: { userId },
    create: {
      userId,
      ...DEFAULT_VOICE_SETTINGS,
      ...data
    },
    update: data
  });

  await auditService.logEvent({
    action: 'VOICE_SETTINGS_UPDATED',
    userId,
    resourceType: 'USER_VOICE_SETTING',
    resourceId: updated.id,
    details: {
      languageMode: updated.languageMode,
      sttProvider: updated.sttProvider,
      ttsProvider: updated.ttsProvider,
      wakeWordEnabled: updated.wakeWordEnabled,
      speakingSpeed: updated.speakingSpeed
    },
    ip
  });

  return serializeVoiceSettings(updated);
}

export async function getVoiceCapabilities(userId = null) {
  const [dgKey, elKey, azKey] = userId
    ? await Promise.all([
        providerKeyService.resolveActiveKey({ userId, provider: 'deepgram' }),
        providerKeyService.resolveActiveKey({ userId, provider: 'elevenlabs' }),
        providerKeyService.resolveActiveKey({ userId, provider: 'azure_speech' })
      ])
    : [null, null, null];

  const hasDeepgram = Boolean(dgKey?.key || process.env.DEEPGRAM_API_KEY);
  const hasAzureRegion = Boolean(process.env.AZURE_SPEECH_REGION);
  const hasAzureSpeech = Boolean((azKey?.key || process.env.AZURE_SPEECH_KEY) && hasAzureRegion);
  const hasElevenLabs = Boolean((elKey?.key || process.env.ELEVENLABS_API_KEY) && process.env.ELEVENLABS_FEMALE_VOICE_ID);

  return {
    supportedLanguages: ['auto', 'en', 'hi'],
    sttProviders: [
      { id: 'deepgram', label: 'Deepgram Nova-3', configured: hasDeepgram, multilingual: true },
      { id: 'azure', label: 'Azure AI Speech STT', configured: hasAzureSpeech, multilingual: true },
      { id: 'browser', label: 'Browser SpeechRecognition (Fallback)', configured: true, multilingual: false }
    ],
    ttsProviders: [
      { id: 'elevenlabs', label: 'ElevenLabs Flash v2.5 (Female)', configured: hasElevenLabs, streaming: true },
      { id: 'azure', label: 'Azure AvaMultilingualNeural (Female)', configured: hasAzureSpeech, streaming: true },
      { id: 'browser', label: 'Browser SpeechSynthesis (Fallback)', configured: true, streaming: false }
    ],
    wakeWord: {
      phrase: 'Hey Friday',
      localOnly: true,
      supportedPlatforms: ['windows-desktop', 'web-active-tab']
    }
  };
}
