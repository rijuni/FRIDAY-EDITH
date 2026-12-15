-- Phase 4.4: Backward-compatible Natural Conversation & Silero VAD settings on UserVoiceSetting
ALTER TABLE `UserVoiceSetting`
  ADD COLUMN `continuousMode` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `vadSensitivity` DOUBLE NOT NULL DEFAULT 0.5,
  ADD COLUMN `silenceThresholdMs` INTEGER NOT NULL DEFAULT 700,
  ADD COLUMN `minSpeechMs` INTEGER NOT NULL DEFAULT 200,
  ADD COLUMN `echoCancellationEnabled` BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN `noiseSuppressionEnabled` BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN `autoGainControlEnabled` BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN `interruptionSensitivity` DOUBLE NOT NULL DEFAULT 0.65;
