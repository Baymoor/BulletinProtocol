import type { Direction } from './contracts';

// Jira and MCP use this pure formatter. Only a published direction is stored.
// The caller must check Jira access before supplying it to this function.
export function projectContext(projectKey: string, direction: Direction): string | null {
  if (!direction.version || !direction.goal?.trim()) return null;

  const sections = [
    '# Project Context · ' + projectKey + ' · v' + direction.version,
    'Check the active direction before submitting work. If it changed, review the new goal first.',
  ];
  function section(title: string, guidance: string, text?: string | null) {
    if (!text?.trim()) return;
    // Keep multiline input inside its own quotation, even if the lead
    // pasted another Markdown heading or a blank line into a field.
    const quoted = text.split(/\r\n?|\n/).map(line => line ? '> ' + line : '>').join('\n');
    sections.push('## ' + title, guidance, quoted);
  }
  section('Project goal', 'Use this intended outcome to decide which work belongs in scope.', direction.goal);
  section('Constraints', 'Keep the work within these limits.', direction.constraints);
  section('Agent instructions', 'Follow these working instructions.', direction.agent_instructions);
  section('Project success', 'Show evidence that the result meets these criteria.', direction.project_success);
  section('Taste', 'Leave this check to a person. Ask for their verdict before claiming approval.', direction.taste);
  section('Pivot reason', 'This explains the change from the previous direction.', direction.pivot_reason);
  return sections.join('\n\n') + '\n';
}
