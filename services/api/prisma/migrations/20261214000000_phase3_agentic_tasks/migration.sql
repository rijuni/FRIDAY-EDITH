-- Phase 3: Agentic Intelligence & Autonomous Task Execution (MySQL 8.0 / 8.4 forward migration)
-- Extends ToolInvocation / ToolApproval non-destructively and creates AgentTask + AgentTaskStep.

-- 1. Extend ToolInvocation with optional task/step links
ALTER TABLE `ToolInvocation`
  ADD COLUMN `taskId` VARCHAR(191) NULL,
  ADD COLUMN `taskStepId` VARCHAR(191) NULL;

CREATE INDEX `ToolInvocation_taskId_idx` ON `ToolInvocation`(`taskId`);

-- 2. Extend ToolApproval with single-use consumption tracking and task/step links
ALTER TABLE `ToolApproval`
  ADD COLUMN `taskId` VARCHAR(191) NULL,
  ADD COLUMN `taskStepId` VARCHAR(191) NULL,
  ADD COLUMN `decisionReason` TEXT NULL,
  ADD COLUMN `consumedAt` DATETIME(3) NULL;

CREATE INDEX `ToolApproval_taskId_idx` ON `ToolApproval`(`taskId`);

-- 3. Create AgentTask table
CREATE TABLE `AgentTask` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `conversationId` VARCHAR(191) NULL,
  `objective` TEXT NOT NULL,
  `goalSummary` TEXT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
  `planJson` LONGTEXT NULL,
  `clarificationJson` LONGTEXT NULL,
  `currentStepIndex` INT NOT NULL DEFAULT 0,
  `maxSteps` INT NOT NULL DEFAULT 12,
  `maxDurationMs` INT NOT NULL DEFAULT 300000,
  `stepCount` INT NOT NULL DEFAULT 0,
  `errorMessage` TEXT NULL,
  `resultSummary` LONGTEXT NULL,
  `metadata` LONGTEXT NULL,
  `startedAt` DATETIME(3) NULL,
  `completedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  INDEX `AgentTask_userId_status_idx`(`userId`, `status`),
  INDEX `AgentTask_userId_createdAt_idx`(`userId`, `createdAt`),
  INDEX `AgentTask_conversationId_idx`(`conversationId`),
  PRIMARY KEY (`id`),
  CONSTRAINT `AgentTask_userId_fkey`
    FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `AgentTask_conversationId_fkey`
    FOREIGN KEY (`conversationId`) REFERENCES `Conversation`(`id`) ON DELETE SET NULL ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 4. Create AgentTaskStep table
CREATE TABLE `AgentTaskStep` (
  `id` VARCHAR(191) NOT NULL,
  `taskId` VARCHAR(191) NOT NULL,
  `stepKey` VARCHAR(191) NOT NULL,
  `stepOrder` INT NOT NULL,
  `title` VARCHAR(191) NOT NULL,
  `description` TEXT NULL,
  `stepType` VARCHAR(191) NOT NULL DEFAULT 'TOOL',
  `toolId` VARCHAR(191) NULL,
  `riskTier` VARCHAR(191) NOT NULL DEFAULT 'READ_ONLY',
  `dependsOnJson` TEXT NULL,
  `inputJson` LONGTEXT NULL,
  `outputJson` LONGTEXT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
  `attemptCount` INT NOT NULL DEFAULT 0,
  `maxAttempts` INT NOT NULL DEFAULT 2,
  `idempotencyKey` VARCHAR(191) NULL,
  `invocationId` VARCHAR(191) NULL,
  `approvalId` VARCHAR(191) NULL,
  `errorMessage` TEXT NULL,
  `startedAt` DATETIME(3) NULL,
  `completedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `AgentTaskStep_idempotencyKey_key`(`idempotencyKey`),
  UNIQUE INDEX `AgentTaskStep_taskId_stepKey_key`(`taskId`, `stepKey`),
  INDEX `AgentTaskStep_taskId_stepOrder_idx`(`taskId`, `stepOrder`),
  INDEX `AgentTaskStep_taskId_status_idx`(`taskId`, `status`),
  PRIMARY KEY (`id`),
  CONSTRAINT `AgentTaskStep_taskId_fkey`
    FOREIGN KEY (`taskId`) REFERENCES `AgentTask`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
