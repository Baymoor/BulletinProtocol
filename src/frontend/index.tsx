import React, { useEffect, useState } from 'react';
import ForgeReconciler, { Button, Heading, Inline, Lozenge, SectionMessage, Stack, Text } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { PanelData, PanelHandoff, PanelResolvers } from '../contracts';

const invoke = makeInvoke<PanelResolvers>();

const STATUS_LOOK = { open: 'inprogress', blocked: 'removed', done: 'success' } as const;

const Handoff = ({ handoff }: { handoff: PanelHandoff }) => (
  <Stack space="space.050">
    <Inline space="space.100" alignBlock="center">
      <Lozenge appearance={STATUS_LOOK[handoff.status] ?? 'default'}>{handoff.status}</Lozenge>
      <Text weight="bold">
        #{handoff.id} {handoff.fromAi} to {handoff.toAi}
      </Text>
      {handoff.prePivot && <Lozenge appearance="moved">pre-pivot v{handoff.directionVersion}</Lozenge>}
    </Inline>
    <Text>{handoff.summary}</Text>
    <Text color="color.text.subtle">Next: {handoff.nextPrompt}</Text>
  </Stack>
);

const App = () => {
  const [data, setData] = useState<PanelData | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = () => setAttempt(current => current + 1);

  useEffect(() => {
    // Never let an earlier request restore protected content after a failed retry.
    let active = true;
    setRefreshing(true);
    invoke('getPanelData')
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setData({ ready: false }); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [attempt]);

  if (!data) return <Text>Loading handoffs...</Text>;

  if (!data.ready) {
    return (
      <SectionMessage appearance="warning">
        <Text>Unable to load this issue. Check your Jira access and app connection.</Text>
        <Button isDisabled={refreshing} onClick={refresh}>Try again</Button>
      </SectionMessage>
    );
  }

  return (
    <Stack space="space.200">
      <Stack space="space.050">
        <Heading as="h3">Direction v{data.direction.version}</Heading>
        <Text>{data.direction.goal ?? 'No direction set for this project yet.'}</Text>
      </Stack>
      {data.handoffs.length === 0 ? (
        <Text color="color.text.subtle">No handoffs on this issue yet.</Text>
      ) : (
        data.handoffs.map((handoff) => <Handoff key={handoff.id} handoff={handoff} />)
      )}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
