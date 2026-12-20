import { sql } from '@forge/sql';
import type { HandoffStatus } from './contracts';
import { validateHttpsReference } from './references';

interface Message {
  id: number;
  direction_version: number;
  from_ai: string;
  summary: string;
  created_at: string;
}

interface IssueRow extends Message {
  parent_id: number | null;
  follow_up_of: number | null;
  to_ai: string;
  next_prompt: string;
  status: HandoffStatus;
  direction_goal: string | null;
  result_id: number | null;
  review_id: number | null;
}

interface Reply extends Message {
  outcome: 'accept' | 'follow_up' | 'close' | null;
}

interface LinkRow {
  handoff_id: number | null;
  reply_id: number | null;
  url: string;
}

const slots = (ids: number[]) => ids.map(() => '?').join(', ');

// Only pass IDs selected from published rows on the authorized issue.
// A request and a reply can both be #1. Keep their link sets distinct.
async function linksFor(column: 'handoff_id' | 'reply_id', ids: number[]) {
  const links = new Map<number, string[]>();
  if (!ids.length) return links;
  const other = column === 'handoff_id' ? 'reply_id' : 'handoff_id';
  const result = await sql.prepare<LinkRow>(
    `SELECT handoff_id, reply_id, url FROM handoff_references
      WHERE ${column} IN (${slots(ids)}) AND ${other} IS NULL
      ORDER BY ordinal_no`
  ).bindParams(...ids).execute();
  for (const row of result.rows) {
    // Refuse to deliver a corrupted, incomplete set to a receiver.
    if (!validateHttpsReference(row.url).ok) throw new Error('Invalid stored reference');
    const id = Number(row[column]);
    const urls = links.get(id) ?? [];
    urls.push(row.url);
    links.set(id, urls);
  }
  return links;
}

// Both callers check issue access with Jira before using this query. The two
// joins are one-to-one because each handoff has at most one reply per kind.
// Rank before LIMIT, so recent traffic cannot bury a result awaiting review.
export async function readExchanges(
  issueKey: string, projectKey: string,
  options: { limit: number; toAi?: string; status?: string; panel?: boolean },
) {
  const where = ['h.issue_key = ?', 'h.project_key = ?', 'h.published = 1'];
  const params = [issueKey, projectKey];
  const waiting = "h.status = 'open' AND r.id IS NOT NULL AND v.id IS NULL";
  if (options.toAi) {
    // A result is routed back to the original sender for review. The stored
    // request still identifies its original recipient for audit purposes.
    where.push(`(CASE WHEN ${waiting} THEN h.from_ai ELSE h.to_ai END) = ?`);
    params.push(options.toAi);
  }
  if (options.status && options.status !== 'all') {
    where.push('h.status = ?');
    params.push(options.status);
  }
  const questionsFirst = options.panel ? "WHEN h.status = 'blocked' AND h.to_ai = 'human' THEN 0" : '';
  const page = await sql.prepare<IssueRow>(
    `SELECT h.id, p.id AS parent_id, f.id AS follow_up_of, h.from_ai, h.to_ai,
            h.status, h.summary, h.next_prompt, h.direction_version, h.created_at,
            d.goal AS direction_goal, r.id AS result_id, v.id AS review_id
       FROM handoffs h
       LEFT JOIN handoffs p ON p.id = h.parent_id AND p.issue_key = h.issue_key
         AND p.project_key = h.project_key AND p.published = 1 AND p.id <> h.id
       LEFT JOIN handoffs f ON f.id = h.follow_up_of AND f.issue_key = h.issue_key
         AND f.project_key = h.project_key AND f.published = 1 AND f.id <> h.id
       LEFT JOIN directions d ON d.project_key = h.project_key AND d.version = h.direction_version
       LEFT JOIN handoff_replies r ON r.handoff_id = h.id AND r.issue_key = h.issue_key
         AND r.kind = 'result' AND r.published = 1
       LEFT JOIN handoff_replies v ON v.handoff_id = h.id AND v.issue_key = h.issue_key
         AND v.kind = 'review' AND v.published = 1
      WHERE ${where.join(' AND ')}
      ORDER BY CASE ${questionsFirst} WHEN ${waiting} THEN 1 ELSE 2 END,
               h.created_at DESC, h.id DESC
      LIMIT ?`
  ).bindParams(...params, options.limit).execute();
  const ids = page.rows.map(row => Number(row.id));
  const replyIds = page.rows.flatMap(row => [row.result_id, row.review_id])
    .filter(id => id != null).map(Number);
  // Batch by source rather than sending one SQL call per card. Read only
  // the replies visible in this page's snapshot, never a later partial save.
  const [links, replyLinks, replies] = await Promise.all([
    linksFor('handoff_id', ids), linksFor('reply_id', replyIds),
    replyIds.length ? sql.prepare<Reply>(
      `SELECT id, direction_version, from_ai, summary, outcome, created_at
         FROM handoff_replies WHERE issue_key = ? AND published = 1 AND id IN (${slots(replyIds)})`
    ).bindParams(issueKey, ...replyIds).execute() : { rows: [] },
  ]);
  const messages = new Map(replies.rows.map(row => [Number(row.id), {
    id: Number(row.id), direction_version: Number(row.direction_version),
    from_ai: row.from_ai, summary: row.summary, created_at: row.created_at,
    reference_urls: replyLinks.get(Number(row.id)) ?? [], outcome: row.outcome ?? undefined,
  }]));
  if (messages.size !== replyIds.length) throw new Error('Missing published reply');
  return page.rows.map(row => ({
    ...row,
    id: Number(row.id),
    follow_up_of: row.follow_up_of == null ? null : Number(row.follow_up_of),
    reference_urls: links.get(Number(row.id)) ?? [],
    result: messages.get(Number(row.result_id)),
    review: messages.get(Number(row.review_id)),
    awaiting_review: row.status === 'open' && row.result_id != null && row.review_id == null,
  }));
}
