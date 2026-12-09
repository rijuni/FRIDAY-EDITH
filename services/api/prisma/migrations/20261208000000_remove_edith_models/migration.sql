-- Controlled V1 Cleanup Migration: Remove E.D.I.T.H.-exclusive tables & relations
-- Preserves all User, Session, AuditLog, ProviderKey, Conversation, Message, Attachment,
-- MemoryItem, KnowledgeBase, DocumentChunk, and F.R.I.D.A.Y. Integration data.

-- 1. Remove retired GitHub integration records (Edith-only) while keeping audit history intact
DELETE FROM `IntegrationState` WHERE `provider` = 'github';
DELETE FROM `IntegrationConnection` WHERE `provider` = 'github';

-- 2. Detach Conversation from WorkspaceProject without altering conversation/message rows
ALTER TABLE `Conversation` DROP FOREIGN KEY `Conversation_projectId_fkey`;
DROP INDEX `Conversation_projectId_idx` ON `Conversation`;
ALTER TABLE `Conversation` DROP COLUMN `projectId`;

-- 3. Drop E.D.I.T.H. tables in foreign-key dependency order
ALTER TABLE `CommandApproval` DROP FOREIGN KEY `CommandApproval_taskId_fkey`;
DROP TABLE `CommandApproval`;

ALTER TABLE `Checkpoint` DROP FOREIGN KEY `Checkpoint_taskId_fkey`;
DROP TABLE `Checkpoint`;

ALTER TABLE `AgentTask` DROP FOREIGN KEY `AgentTask_projectId_fkey`;
ALTER TABLE `AgentTask` DROP FOREIGN KEY `AgentTask_userId_fkey`;
DROP TABLE `AgentTask`;

ALTER TABLE `WorkspaceProject` DROP FOREIGN KEY `WorkspaceProject_userId_fkey`;
DROP TABLE `WorkspaceProject`;
