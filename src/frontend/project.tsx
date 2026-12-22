import { useEffect, useState } from 'react';
import ForgeReconciler, { Box, Button, Heading, Inline, Label, SectionMessage, Stack, Text, TextArea, xcss } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { Direction, ProjectData, ProjectResolvers } from '../contracts';
import DirectionEditor from './DirectionEditor';
import { DirectionSummary } from './DirectionOverview';
import { RepositoryLink } from './ReferenceLinks';
import { projectContext } from '../project-context';
import BulletinBoard from './BulletinBoard';
import AgentSetup from './AgentSetup';
import { readHandoffLink, type HandoffLink } from './handoff-link';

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
  const [showMarkdown, setShowMarkdown] = useState(false);
  const [showBoard, setShowBoard] = useState(false);
  const [link, setLink] = useState<HandoffLink | null>();

  // Read the URL once, in parallel with Project Context. A normal project
  // visit must not load a board card or interrupt an editor on refresh.
  useEffect(() => {
    let active = true;
    readHandoffLink().catch(() => null).then(target => {
      if (active) setLink(target);
    });
    return () => { active = false; };
  }, []);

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
  if (!data || link === undefined) return <Text>Loading project direction…</Text>;
  if (!data.ready) {
    return (
      <SectionMessage appearance="warning" title="Project direction unavailable">
        <Text>Just installed? Setup can take a few minutes. Wait, then try again. Otherwise check your Jira access.</Text>
        <Button isDisabled={refreshing} onClick={() => load()}>Try again</Button>
      </SectionMessage>
    );
  }

  const initialLink = link?.issueKey.startsWith(data.projectKey + '-') ? link : null;
  if (initialLink || showBoard) {
    return <BulletinBoard initialLink={initialLink} onClose={() => {
      // Recheck the direction and the viewer before showing project data again.
      setLink(null);
      setShowBoard(false);
      setData(null);
      load();
    }} />;
  }
  const { projectKey, direction, earlier, canSteer } = data;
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

  // Always preview the active version, even when browsing an older one.
  const markdown = projectContext(projectKey, direction);
  const prompt = `Before starting a task or editing files, call Bulletin Protocol's get-direction for ${projectKey}. ` +
    'Read project_context and confirm the version and goal. ' +
    (direction.repository_url ? 'Check direction.repository_url against your workspace before editing. ' : '') +
    'If unavailable, pause and tell me.';
  return (
    <Stack space="space.250">
      <Inline>
        <Button testId="open-board" isDisabled={refreshing} onClick={() => setShowBoard(true)}>
          Open Bulletin Board
        </Button>
      </Inline>
      <DirectionSummary
        direction={direction}
        refreshing={refreshing}
        onRefresh={() => load(earlier?.version)}
        onSteer={canSteer ? () => setCopyFrom(direction) : undefined}
      />
      {!canSteer && <Text>Only the Jira project lead can publish a direction.</Text>}
      {markdown && (
        <Stack space="space.100">
          <Label labelFor="agent-prompt">Prompt for a fresh agent session</Label>
          <TextArea id="agent-prompt" name="agentPrompt" testId="agent-prompt"
            isReadOnly minimumRows={2} resize="vertical" value={prompt} />
          <Inline>
            <Button appearance="subtle" testId="context-toggle" onClick={() => setShowMarkdown(!showMarkdown)}>
              {showMarkdown ? 'Hide Markdown' : 'View Markdown sent to agents'}
            </Button>
          </Inline>
          {showMarkdown && (
            <Stack space="space.050">
              <Label labelFor="project-context">Project Context · v{direction.version}</Label>
              <TextArea id="project-context" name="projectContext" testId="project-context"
                isReadOnly minimumRows={10} resize="vertical" value={markdown} />
              <Text size="small">Agents receive this Markdown when they call get-direction. Only the project lead can update it through Change direction.</Text>
            </Stack>
          )}
        </Stack>
      )}
      <AgentSetup projectKey={projectKey} direction={direction} canSteer={canSteer} />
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
                <RepositoryLink url={earlier.repository_url} />
                {earlier.constraints && <Text>Constraints · {earlier.constraints}</Text>}
                {earlier.agent_instructions && <Text>Agent instructions · {earlier.agent_instructions}</Text>}
                {earlier.project_success && <Text>Project success · {earlier.project_success}</Text>}
                {earlier.taste && <Text>Taste · {earlier.taste}</Text>}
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
