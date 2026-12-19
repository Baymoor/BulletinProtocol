import { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, Heading, Inline, SectionMessage, Stack, Text, xcss } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { Direction, ProjectData, ProjectResolvers } from '../contracts';
import DirectionEditor from './DirectionEditor';
import { DirectionSummary } from './DirectionOverview';

const invoke = makeInvoke<ProjectResolvers>();
const historyStyle = xcss({
  backgroundColor: 'elevation.surface.sunken',
  borderRadius: 'border.radius',
  padding: 'space.200',
});

function ProjectPage() {
  const [data, setData] = useState<ProjectData | null>(null);
  const [request, setRequest] = useState<{ earlierVersion?: number }>({});
  const [refreshing, setRefreshing] = useState(true);
  const [copyFrom, setCopyFrom] = useState<Direction | null>(null);

  // Load a single historical version only when a viewer requests it.
  // Never bring back data from a slower, superseded request.
  useEffect(() => {
    let active = true;
    invoke('getProjectData', request)
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setData({ ready: false }); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [request]);

  const load = (earlierVersion?: number) => {
    setRefreshing(true);
    setRequest(earlierVersion === undefined ? {} : { earlierVersion });
  };
  if (!data) return <Text>Loading project direction…</Text>;
  if (!data.ready) {
    return (
      <SectionMessage appearance="warning" title="Project direction unavailable">
        <Text>Check your Jira access and try again.</Text>
        <Button isDisabled={refreshing} onClick={() => load()}>Try again</Button>
      </SectionMessage>
    );
  }

  const { direction, earlier, canSteer } = data;
  if (canSteer && copyFrom) {
    return (
      <Stack space="space.150">
        {copyFrom.version !== direction.version && (
          <Text>Draft copied from v{copyFrom.version}. The active direction stays unchanged until you save.</Text>
        )}
        <DirectionEditor
          initial={direction}
          copyFrom={copyFrom}
          save={input => invoke('saveProjectDirection', input)}
          onClose={() => {
            setCopyFrom(null);
            setData(null);
            load();
          }}
        />
      </Stack>
    );
  }

  return (
    <Stack space="space.250">
      <DirectionSummary
        direction={direction}
        refreshing={refreshing}
        onRefresh={() => load(earlier?.version)}
        onSteer={canSteer ? () => setCopyFrom(direction) : undefined}
      />
      {!canSteer && <Text>Only the Jira project lead can publish a direction.</Text>}
      {direction.version > 1 && (
        <Stack space="space.150">
          <Inline alignBlock="center" spread="space-between" shouldWrap space="space.100">
            <Heading as="h3" size="small">Direction history</Heading>
            <Button appearance="subtle" isDisabled={refreshing} testId="history-toggle"
              onClick={() => load(earlier ? undefined : direction.version - 1)}>
              {earlier ? 'Hide history' : 'View earlier versions'}
            </Button>
          </Inline>
          {earlier && (
            <Box xcss={historyStyle} testId="history-card">
              <Stack space="space.150">
                <Heading as="h4" size="small">Earlier direction · v{earlier.version}</Heading>
                {earlier.since && <Text size="small">Published {earlier.since}</Text>}
                <Text weight="semibold">{earlier.goal}</Text>
                {earlier.constraints && <Text>Constraints · {earlier.constraints}</Text>}
                {earlier.agent_instructions && <Text>Agent instructions · {earlier.agent_instructions}</Text>}
                {earlier.pivot_reason && <Text>Pivot reason · {earlier.pivot_reason}</Text>}
                <Inline shouldWrap space="space.100">
                  <Button testId="history-older" isDisabled={refreshing || earlier.version <= 1}
                    onClick={() => load(earlier.version - 1)}>Older</Button>
                  <Button testId="history-newer" isDisabled={refreshing || earlier.version >= direction.version - 1}
                    onClick={() => load(earlier.version + 1)}>Newer</Button>
                  {canSteer && (
                    <Button testId="history-copy" isDisabled={refreshing}
                      onClick={() => setCopyFrom(earlier)}>Use as new draft</Button>
                  )}
                </Inline>
              </Stack>
            </Box>
          )}
        </Stack>
      )}
    </Stack>
  );
}

ForgeReconciler.render(<ProjectPage />);
