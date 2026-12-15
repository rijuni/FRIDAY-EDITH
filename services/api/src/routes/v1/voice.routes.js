import { Router } from 'express';
import { z } from 'zod';
import { GLOBAL_PTT_SHORTCUT_RE } from '@friday-edith/voice-core';
import { validate } from '../../middleware/validate.js';
import { prisma } from '../../repositories/prisma.js';
import {
  getUserVoiceSettings,
  getVoiceCapabilities,
  upsertUserVoiceSettings
} from '../../modules/voice/voiceConfig.service.js';

export const voiceRouter = Router();

const updateVoiceSettingsSchema = {
  body: z.object({
    languageMode: z.enum(['auto', 'en', 'hi']).optional(),
    sttProvider: z.enum(['deepgram', 'azure', 'browser']).optional(),
    ttsProvider: z.enum(['elevenlabs', 'azure', 'browser']).optional(),
    voiceId: z.string().trim().min(1).max(120).nullable().optional(),
    speakingSpeed: z.number().min(0.75).max(1.5).optional(),
    wakeWordEnabled: z.boolean().optional(),
    wakeWordSensitivity: z.number().min(0.1).max(0.95).optional(),
    pttMode: z.enum(['hold', 'toggle']).optional(),
    preferredInputDeviceId: z.string().trim().max(255).nullable().optional(),
    preferredOutputDeviceId: z.string().trim().max(255).nullable().optional(),
    continuousMode: z.boolean().optional(),
    vadSensitivity: z.number().min(0.1).max(0.95).optional(),
    silenceThresholdMs: z.number().int().min(250).max(5000).optional(),
    minSpeechMs: z.number().int().min(64).max(2000).optional(),
    echoCancellationEnabled: z.boolean().optional(),
    noiseSuppressionEnabled: z.boolean().optional(),
    autoGainControlEnabled: z.boolean().optional(),
    interruptionSensitivity: z.number().min(0.1).max(0.95).optional(),
    globalPttShortcut: z.string().trim().min(3).max(80).regex(GLOBAL_PTT_SHORTCUT_RE, 'Invalid global PTT shortcut accelerator').optional(),
    closeToTray: z.boolean().optional(),
    startMinimized: z.boolean().optional()
  }).strict().refine((v) => Object.keys(v).length > 0, 'At least one voice setting must be provided')
};

const createVoiceSessionSchema = {
  body: z.object({
    conversationId: z.string().min(1).max(64).optional()
  }).strict().optional()
};

voiceRouter.get('/settings', async (req, res, next) => {
  try {
    const settings = await getUserVoiceSettings(req.user.id);
    res.status(200).json({ status: 'success', data: { settings } });
  } catch (err) {
    next(err);
  }
});

voiceRouter.patch('/settings', validate(updateVoiceSettingsSchema), async (req, res, next) => {
  try {
    const settings = await upsertUserVoiceSettings({
      userId: req.user.id,
      updates: req.body,
      ip: req.ip
    });
    res.status(200).json({ status: 'success', data: { settings } });
  } catch (err) {
    next(err);
  }
});

voiceRouter.get('/capabilities', async (req, res, next) => {
  try {
    const capabilities = await getVoiceCapabilities(req.user.id);
    res.status(200).json({ status: 'success', data: { capabilities } });
  } catch (err) {
    next(err);
  }
});

voiceRouter.post('/session', validate(createVoiceSessionSchema), async (req, res, next) => {
  try {
    const conversationId = req.body?.conversationId || null;
    if (conversationId) {
      const conv = await prisma.conversation.findFirst({
        where: { id: conversationId, userId: req.user.id },
        select: { id: true }
      });
      if (!conv) {
        return res.status(404).json({ status: 'fail', statusCode: 404, message: 'Conversation not found' });
      }
    }

    const [settings, capabilities] = await Promise.all([
      getUserVoiceSettings(req.user.id),
      getVoiceCapabilities(req.user.id)
    ]);

    res.status(200).json({
      status: 'success',
      data: {
        sessionTicket: {
          wsPath: '/v1/friday/voice/ws',
          conversationId,
          settings,
          capabilities
        }
      }
    });
  } catch (err) {
    next(err);
  }
});
