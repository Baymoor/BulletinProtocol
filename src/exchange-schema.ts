// Append these steps to the three original migrations. A site with existing
// data must still be able to read its old handoffs and Jira decisions. NULL
// submission IDs let those legacy rows coexist under the new unique index.
// Each operation can run again after an interrupted migration.
export const EXCHANGE_MIGRATIONS = [
  ['v004_handoff_published',
    'ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS published INT NOT NULL DEFAULT 1'],
  ['v005_handoff_submission',
    'ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS submission_id VARCHAR(128) NULL'],
  ['v006_handoff_fingerprint',
    'ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS fingerprint VARCHAR(64) NULL'],
  ['v007_handoff_retry_key',
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_handoff_submission ON handoffs (issue_key, created_by, submission_id)'],
  ['v008_handoff_follow_up',
    'ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS follow_up_of BIGINT NULL'],
  ['v009_one_follow_up',
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_handoff_follow_up ON handoffs (follow_up_of)'],
  ['v010_create_replies', `
    CREATE TABLE IF NOT EXISTS handoff_replies (
      id                BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
      handoff_id        BIGINT        NOT NULL,
      kind              VARCHAR(16)   NOT NULL,
      issue_key         VARCHAR(48)   NOT NULL,
      direction_version INT           NOT NULL,
      from_ai           VARCHAR(16)   NOT NULL,
      created_by        VARCHAR(128)  NOT NULL,
      created_at        DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
      summary           VARCHAR(2000) NOT NULL,
      outcome           VARCHAR(16)   NULL,
      submission_id     VARCHAR(128)  NOT NULL,
      fingerprint       VARCHAR(64)   NOT NULL,
      published         INT           NOT NULL DEFAULT 0,
      UNIQUE KEY uq_reply_stage (handoff_id, kind),
      UNIQUE KEY uq_reply_submission (issue_key, created_by, submission_id)
    )
  `],
  // A URL has one source. The application supplies exactly one non-null ID,
  // checks that source on the authorized issue and preserves input order.
  // Separate keys allow a handoff and a reply to share the same numeric ID.
  ['v011_create_references', `
    CREATE TABLE IF NOT EXISTS handoff_references (
      id            BIGINT        NOT NULL AUTO_INCREMENT PRIMARY KEY,
      handoff_id    BIGINT        NULL,
      reply_id      BIGINT        NULL,
      ordinal_no    INT           NOT NULL,
      url           VARCHAR(2000) NOT NULL,
      UNIQUE KEY uq_handoff_link (handoff_id, ordinal_no),
      UNIQUE KEY uq_reply_link (reply_id, ordinal_no)
    )
  `],
  // Persist the reviewer's decision before creating a follow-up. If a
  // network call stops midway the same review can finish exactly once.
  ['v012_review_remaining_work',
    'ALTER TABLE handoff_replies ADD COLUMN IF NOT EXISTS still_needed VARCHAR(4000) NULL'],
  ['v013_review_next_agent',
    'ALTER TABLE handoff_replies ADD COLUMN IF NOT EXISTS next_agent VARCHAR(16) NULL'],
  ['v014_review_alert',
    'ALTER TABLE handoff_replies ADD COLUMN IF NOT EXISTS alert_lead INT NOT NULL DEFAULT 0'],
] as const;
