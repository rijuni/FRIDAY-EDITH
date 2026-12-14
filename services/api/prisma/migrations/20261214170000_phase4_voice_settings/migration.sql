-- Phase 4.2: Persistent Per-User Voice Settings (MySQL 8.0 / 8.4 forward migration)
CREATE TABLE `UserVoiceSetting` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `languageMode` VARCHAR(191) NOT NULL DEFAULT 'auto',
  `sttProvider` VARCHAR(191) NOT NULL DEFAULT 'deepgram',
  `ttsProvider` VARCHAR(191) NOT NULL DEFAULT 'elevenlabs',
  `voiceId` VARCHAR(191) NULL,
  `speakingSpeed` DOUBLE NOT NULL DEFAULT 1.0,
  `wakeWordEnabled` BOOLEAN NOT NULL DEFAULT false,
  `wakeWordSensitivity` DOUBLE NOT NULL DEFAULT 0.5,
  `pttMode` VARCHAR(191) NOT NULL DEFAULT 'hold',
  `preferredInputDeviceId` VARCHAR(255) NULL,
  `preferredOutputDeviceId` VARCHAR(255) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `UserVoiceSetting_userId_key`(`userId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `UserVoiceSetting_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
