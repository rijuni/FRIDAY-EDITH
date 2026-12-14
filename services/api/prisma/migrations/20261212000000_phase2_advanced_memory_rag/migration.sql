-- Phase 2: Advanced Memory & RAG (MySQL 8.0 / 8.4 forward migration)
-- Preserves all existing MemoryItem, KnowledgeBase, and DocumentChunk rows.

-- 1. Extend MemoryItem with semantic memory taxonomy, approval status, importance, hashes, and embeddings
ALTER TABLE `MemoryItem`
  ADD COLUMN `memoryType` VARCHAR(191) NOT NULL DEFAULT 'USER_FACT',
  ADD COLUMN `status` VARCHAR(191) NOT NULL DEFAULT 'APPROVED',
  ADD COLUMN `importance` DOUBLE NOT NULL DEFAULT 0.7,
  ADD COLUMN `contentHash` VARCHAR(64) NULL,
  ADD COLUMN `conflictWithId` VARCHAR(191) NULL,
  ADD COLUMN `embeddingJson` LONGTEXT NULL,
  ADD COLUMN `embeddingModel` VARCHAR(191) NULL,
  ADD COLUMN `embeddingDims` INT NOT NULL DEFAULT 0,
  ADD COLUMN `lastAccessedAt` DATETIME(3) NULL,
  ADD COLUMN `accessCount` INT NOT NULL DEFAULT 0;

CREATE INDEX `MemoryItem_userId_status_idx` ON `MemoryItem`(`userId`, `status`);
CREATE INDEX `MemoryItem_userId_memoryType_idx` ON `MemoryItem`(`userId`, `memoryType`);
CREATE INDEX `MemoryItem_userId_contentHash_idx` ON `MemoryItem`(`userId`, `contentHash`);

-- 2. Create KnowledgeDocument table for duplicate detection, processing status, versioned re-indexing, and page provenance
CREATE TABLE `KnowledgeDocument` (
  `id` VARCHAR(191) NOT NULL,
  `knowledgeBaseId` VARCHAR(191) NOT NULL,
  `filename` VARCHAR(191) NOT NULL,
  `mimeType` VARCHAR(191) NOT NULL,
  `sizeBytes` INT NOT NULL DEFAULT 0,
  `contentHash` VARCHAR(64) NULL,
  `pageCount` INT NULL,
  `metadata` LONGTEXT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'INDEXED',
  `errorMessage` TEXT NULL,
  `version` INT NOT NULL DEFAULT 1,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  UNIQUE INDEX `KnowledgeDocument_knowledgeBaseId_filename_key`(`knowledgeBaseId`, `filename`),
  INDEX `KnowledgeDocument_knowledgeBaseId_contentHash_idx`(`knowledgeBaseId`, `contentHash`),
  INDEX `KnowledgeDocument_knowledgeBaseId_status_idx`(`knowledgeBaseId`, `status`),
  PRIMARY KEY (`id`),
  CONSTRAINT `KnowledgeDocument_knowledgeBaseId_fkey`
    FOREIGN KEY (`knowledgeBaseId`) REFERENCES `KnowledgeBase`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- 3. Extend DocumentChunk with KnowledgeDocument relation, page/section metadata, and dense embeddings
ALTER TABLE `DocumentChunk`
  ADD COLUMN `documentId` VARCHAR(191) NULL,
  ADD COLUMN `pageNumber` INT NULL,
  ADD COLUMN `sectionLabel` VARCHAR(191) NULL,
  ADD COLUMN `charStart` INT NOT NULL DEFAULT 0,
  ADD COLUMN `charEnd` INT NOT NULL DEFAULT 0,
  ADD COLUMN `embeddingJson` LONGTEXT NULL,
  ADD COLUMN `embeddingModel` VARCHAR(191) NULL,
  ADD COLUMN `embeddingDims` INT NOT NULL DEFAULT 0;

CREATE INDEX `DocumentChunk_documentId_idx` ON `DocumentChunk`(`documentId`);
CREATE INDEX `DocumentChunk_knowledgeBaseId_title_idx` ON `DocumentChunk`(`knowledgeBaseId`, `title`);

ALTER TABLE `DocumentChunk`
  ADD CONSTRAINT `DocumentChunk_documentId_fkey`
    FOREIGN KEY (`documentId`) REFERENCES `KnowledgeDocument`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- 4. Safely backfill KnowledgeDocument rows for any pre-existing DocumentChunk records
INSERT IGNORE INTO `KnowledgeDocument` (`id`, `knowledgeBaseId`, `filename`, `mimeType`, `sizeBytes`, `status`, `version`, `createdAt`, `updatedAt`)
SELECT
  LEFT(CONCAT('kdoc_', SHA2(CONCAT(t.`knowledgeBaseId`, ':', t.`filename`), 256)), 32),
  t.`knowledgeBaseId`,
  t.`filename`,
  'text/plain',
  0,
  'INDEXED',
  1,
  t.`minCreatedAt`,
  t.`maxCreatedAt`
FROM (
  SELECT
    `knowledgeBaseId`,
    COALESCE(`title`, 'untitled') AS `filename`,
    MIN(`createdAt`) AS `minCreatedAt`,
    MAX(`createdAt`) AS `maxCreatedAt`
  FROM `DocumentChunk`
  GROUP BY `knowledgeBaseId`, COALESCE(`title`, 'untitled')
) AS t;

UPDATE `DocumentChunk` dc
JOIN `KnowledgeDocument` kd
  ON kd.`knowledgeBaseId` = dc.`knowledgeBaseId`
  AND kd.`filename` = COALESCE(dc.`title`, 'untitled')
SET dc.`documentId` = kd.`id`
WHERE dc.`documentId` IS NULL;
