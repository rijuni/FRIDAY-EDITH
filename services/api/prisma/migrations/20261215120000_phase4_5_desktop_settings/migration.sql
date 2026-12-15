-- Phase 4.5: Backward-compatible Windows Desktop preferences on UserVoiceSetting
ALTER TABLE `UserVoiceSetting`
  ADD COLUMN `globalPttShortcut` VARCHAR(191) NOT NULL DEFAULT 'CommandOrControl+Shift+Space',
  ADD COLUMN `closeToTray` BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN `startMinimized` BOOLEAN NOT NULL DEFAULT false;
