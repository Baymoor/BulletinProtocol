import { useEffect, useState } from 'react';
import { makeInvoke } from '@forge/bridge';
import { Badge, Box, Button, Heading, Inline, Link, Lozenge, SectionMessage, Stack, Text, xcss } from '@forge/react';
import type { BoardData, BoardItem, BoardLane, ProjectResolvers } from '../contracts';
import IssueWorkspace from './IssueWorkspace';
import type { HandoffLink } from './handoff-link';

const invoke = makeInvoke<ProjectResolvers>();
const columns = [
  { lane: 'attention', title: 'Needs attention', appearance: 'moved', empty: 'No decisions waiting.' },
  { lane: 'progress', title: 'In Progress', appearance: 'inprogress', empty: 'No active work.' },
  { lane: 'completed', title: 'Completed', appearance: 'success', empty: 'No completed work yet.' },
] as const satisfies readonly { lane: BoardLane; title: string; appearance: string; empty: string }[];

const laneStyle = xcss({
  backgroundColor: 'elevation.surface.sunken', padding: 'space.150',
  borderRadius: 'border.radius', width: '290px', flexGrow: 1, maxWidth: '100%',
});
const cardStyle = xcss({
  backgroundColor: 'elevation.surface.raised', padding: 'space.150',
  borderRadius: 'border.radius', borderWidth: 'border.width', borderStyle: 'solid', borderColor: 'color.border',
});

function WorkCard({ item, onOpen }: { item: BoardItem; onOpen: () => void }) {
  const { issueKey, title, active, decisions, completed, unresolved, unassigned } = item;
  return (
    <Box xcss={cardStyle} testId={'work-' + issueKey}>
      <Stack space="space.100">
        <Link href={'/browse/' + issueKey}>{issueKey}</Link>
        <Text weight="semibold">{title}</Text>
        {decisions > 0 && (
          <Text weight="medium">{decisions} {decisions === 1 ? 'decision' : 'decisions'} pending</Text>
        )}
        {unresolved > 0 && <Text>{unresolved} unresolved after final review</Text>}
        {unassigned > 0 && <Text>{unassigned} awaiting reassignment</Text>}
        <Text size="small" color="color.text.subtle">{active} active · {completed} completed</Text>
        <Inline>
          <Button testId={'expand-' + issueKey} onClick={onOpen}>
            {decisions ? 'Review questions' : 'View handoffs'}
          </Button>
        </Inline>
      </Stack>
    </Box>
  );
}

interface Selection {
  issueKey: string;
  handoffId?: number;
  clear?: () => void;
}

export default function BulletinBoard({ onClose, initialLink }: { onClose: () => void; initialLink: HandoffLink | null }) {
  const [data, setData] = useState<BoardData | null>(null);
  const [selected, setSelected] = useState<Selection | null>(initialLink);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (selected) return;
    let active = true;
    invoke('getBoard')
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setData({ ready: false }); });
    return () => { active = false; };
  }, [selected, attempt]);

  // Expanding a card rechecks access. Returning reloads the board so a
  // decision can move the card without editing Jira's own workflow.
  if (selected) {
    const { issueKey, handoffId } = selected;
    const select = (next: Selection | null) => {
      setSelected(next);
      selected.clear?.();
    };
    return (
      <Stack space="space.200">
        <Heading as="h2" size="medium">Bulletin Board · {issueKey}</Heading>
        <IssueWorkspace key={issueKey + '-' + (handoffId ?? 'all')} card={{
          issueKey, handoffId, onClose: () => select(null),
          onShowAll: handoffId ? () => select({ issueKey }) : undefined,
        }} />
      </Stack>
    );
  }
  return (
    <Stack space="space.200">
      <Inline alignBlock="center" spread="space-between" shouldWrap space="space.100">
        <Heading as="h2" size="medium">Bulletin Board</Heading>
        <Inline space="space.100" shouldWrap>
          <Button testId="board-context" onClick={onClose}>Project Context</Button>
          <Button testId="board-refresh" iconBefore="refresh" isDisabled={!data} onClick={() => {
            setData(null);
            setAttempt(value => value + 1);
          }}>Refresh</Button>
        </Inline>
      </Inline>
      {!data ? <Text>Loading work items…</Text> : !data.ready ? (
        <SectionMessage appearance="warning" title="Bulletin Board unavailable">
          <Text>Just installed? Setup can take a few minutes. Wait, then refresh. Otherwise check your Jira access.</Text>
        </SectionMessage>
      ) : (
        <Stack space="space.150">
          <Text size="small" color="color.text.subtle">
            {data.items.length
              ? 'Each card groups the handoffs for one Jira work item. A pending question can leave other work free to continue.'
              : 'Your first card appears when an agent publishes a handoff on a Jira work item you can access.'}
          </Text>
          <Inline shouldWrap space="space.150" alignBlock="start">
            {columns.map(column => {
              const items = data.items.filter(item => item.lane === column.lane);
              return (
                <Box key={column.lane} xcss={laneStyle} testId={'lane-' + column.lane}>
                  <Stack space="space.150">
                    <Inline alignBlock="center" spread="space-between">
                      <Lozenge appearance={column.appearance}>{column.title}</Lozenge>
                      <Badge appearance="default">{items.length}</Badge>
                    </Inline>
                    {!items.length && <Text size="small">{column.empty}</Text>}
                    {items.map(item => (
                      <WorkCard key={item.issueKey} item={item} onOpen={() => {
                        setData(null);
                        setSelected({ issueKey: item.issueKey });
                      }} />
                    ))}
                  </Stack>
                </Box>
              );
            })}
          </Inline>
        </Stack>
      )}
    </Stack>
  );
}
