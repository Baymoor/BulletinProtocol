// Reserve an agent's request before asking Jira to create a task. A lost
// response must never let a second call send another Jira POST. The key
// includes the caller and project. Only hashes and the Jira key persist here.
export const CREATE_TASK_RECEIPTS = `
  CREATE TABLE IF NOT EXISTS task_receipts (
    request_key CHAR(64) PRIMARY KEY,
    fingerprint CHAR(64) NOT NULL,
    issue_key VARCHAR(48) NULL
  )
`;
