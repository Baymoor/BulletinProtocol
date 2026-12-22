// Keep the first three tables unchanged for installed sites. The additive
// exchange migrations add result/review rows and source-specific links.
//
// Forge SQL (TiDB, MySQL-compatible) does NOT enforce foreign keys, so the
// relations below are logical. Writers check them before every insert:
//   handoffs.direction_version -> directions (project_key, version)
//   handoffs.parent_id         -> handoffs.id
//   artifacts.handoff_id       -> handoffs.id
//
// Design notes:
// - The active direction is the row with the highest version per project.
//   A pivot is one INSERT. Nothing gets updated, history stays intact.
// - "Pre-pivot" is derived at read time (direction_version < active version),
//   so it is never stored and can never be out of sync.
// - VARCHAR instead of TEXT keeps the data visible in the Developer Console
//   schema viewer (TEXT columns are hidden there).
// - AUTO_INCREMENT keeps ids short, which LLMs copy more reliably than
//   AUTO_RANDOM ids. The docs advise against it for very large tables only.

import { migrationRunner } from '@forge/sql';
import { Queue } from '@forge/events';
import { EXCHANGE_MIGRATIONS } from './exchange-schema';
import { IMPACT_MIGRATIONS } from './impact-schema';
import { CREATE_TASK_RECEIPTS } from './task-schema';

export const CREATE_DIRECTIONS = `
  CREATE TABLE IF NOT EXISTS directions (
    id                 BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
    project_key        VARCHAR(32)   NOT NULL,
    version            INT           NOT NULL,
    goal               VARCHAR(2000) NOT NULL,
    constraints_text   VARCHAR(4000) NULL,
    agent_instructions VARCHAR(4000) NULL,
    pivot_reason       VARCHAR(1000) NULL,
    created_by         VARCHAR(128)  NOT NULL,
    created_at         DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_directions_project_version (project_key, version)
  )
`;

export const CREATE_HANDOFFS = `
  CREATE TABLE IF NOT EXISTS handoffs (
    id                BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
    project_key       VARCHAR(32)   NOT NULL,
    issue_key         VARCHAR(48)   NOT NULL,
    direction_version INT           NOT NULL,
    parent_id         BIGINT        NULL,
    from_ai           VARCHAR(16)   NOT NULL,
    to_ai             VARCHAR(16)   NOT NULL,
    summary           VARCHAR(2000) NOT NULL,
    next_prompt       VARCHAR(4000) NOT NULL,
    status            VARCHAR(16)   NOT NULL DEFAULT 'open',
    created_by        VARCHAR(128)  NOT NULL,
    created_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_handoffs_issue (issue_key, created_at),
    KEY idx_handoffs_project_version (project_key, direction_version)
  )
`;

export const CREATE_ARTIFACTS = `
  CREATE TABLE IF NOT EXISTS artifacts (
    id            BIGINT       NOT NULL AUTO_INCREMENT PRIMARY KEY,
    handoff_id    BIGINT       NOT NULL,
    issue_key     VARCHAR(48)  NOT NULL,
    attachment_id VARCHAR(32)  NOT NULL,
    filename      VARCHAR(255) NOT NULL,
    mime_type     VARCHAR(127) NULL,
    size_bytes    BIGINT       NULL,
    created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_artifacts_handoff_attachment (handoff_id, attachment_id),
    KEY idx_artifacts_issue (issue_key)
  )
`;

// One migrationRunner chain per app. Names must be unique and never change.
const migrations = migrationRunner
  .enqueue('v001_create_directions', CREATE_DIRECTIONS)
  .enqueue('v002_create_handoffs', CREATE_HANDOFFS)
  .enqueue('v003_create_artifacts', CREATE_ARTIFACTS);

for (const [name, ddl] of EXCHANGE_MIGRATIONS) {
  migrations.enqueue(name, ddl);
}

// Existing rows keep their version and receive NULL for both new fields.
// Register separate steps so a retry can resume between column additions.
export const DIRECTION_MIGRATIONS = [
  ['v015_direction_success', 'ALTER TABLE directions ADD COLUMN IF NOT EXISTS project_success VARCHAR(2000) NULL'],
  ['v016_direction_taste', 'ALTER TABLE directions ADD COLUMN IF NOT EXISTS taste VARCHAR(2000) NULL'],
] as const;
for (const [name, ddl] of DIRECTION_MIGRATIONS) {
  migrations.enqueue(name, ddl);
}

// CG-12: the project lead's changes to the impact of a question. One new
// table, so every earlier table and row stays as it is.
for (const [name, ddl] of IMPACT_MIGRATIONS) {
  migrations.enqueue(name, ddl);
}

migrations.enqueue('v018_create_task_receipts', CREATE_TASK_RECEIPTS);

// Each version keeps the repository that was current when the lead saved
// it. Existing rows get NULL, so a later link never rewrites past context.
export const ADD_DIRECTION_REPOSITORY_URL =
  'ALTER TABLE directions ADD COLUMN IF NOT EXISTS repository_url VARCHAR(1000) NULL';
migrations.enqueue('v019_direction_repository_url', ADD_DIRECTION_REPOSITORY_URL);

const queue = new Queue({ key: 'schema-migration-queue' });

// Called by the install/upgrade trigger and the hourly scheduled trigger.
export const enqueueMigration = async () => {
  await queue.push({ body: {} });
};

const RETRY_TIMEOUT_MS = 60000;
const RETRY_DELAY_MS = 2000;

// Called by the queue consumer. Already applied migrations are skipped.
export const runMigration = async () => {
  const deadline = Date.now() + RETRY_TIMEOUT_MS;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const applied = await migrations.run();
      console.log('Schema migrations applied:', JSON.stringify(applied));
      return;
    } catch (error) {
      lastError = error;
      console.error('Schema migration attempt failed:', error instanceof Error ? error.message : 'Unknown error');
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
  throw lastError; // lets the async events API retry the event
};
