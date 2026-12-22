import { useEffect, useRef, useState } from 'react';
import { Button, Inline, Link, SectionMessage, Stack, Text } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { Direction, PanelData, PanelHandoff, PanelResolvers, ProjectResolvers } from '../contracts';
import DirectionOverview from './DirectionOverview';
import { RepositoryLink } from './ReferenceLinks';
import DirectionEditor from './DirectionEditor';
import DecisionForm from './DecisionForm';

interface Draft {
  question: PanelHandoff;
  base: Direction;
  decision: string;
  nextStep: string;
}

const invoke = makeInvoke<PanelResolvers>();

const boardInvoke = makeInvoke<ProjectResolvers>();

// A board card uses the same editor, conflict handling and retry guard as
// the panel. Different bridge actions keep each trusted Jira context intact.
interface BoardCard {
  issueKey: string;
  handoffId?: number;
  onShowAll?: () => void;
  onClose: () => void;
}

export default function IssueWorkspace({ card }: { card?: BoardCard }) {
  const issueKey = card?.issueKey;
  const handoffId = card?.handoffId;
  const [data, setData] = useState<PanelData | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  // Keep the full project brief out of the way until this viewer asks for
  // it. Opening a different card mounts a fresh workspace, collapsed again.
  const [contextExpanded, setContextExpanded] = useState(false);
  const [editingDirection, setEditingDirection] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [impactError, setImpactError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newDirection, setNewDirection] = useState<Direction | null>(null);
  // The ID of a question whose answer was just refused because it already had
  // one. While it is set, a notice above the list explains what happened.
  const [answeredQuestion, setAnsweredQuestion] = useState<number | null>(null);
  // A second click can arrive before the first state update is rendered.
  const submitting = useRef(false);
  const refresh = () => setAttempt(current => current + 1);

  useEffect(() => {
    // Never let an earlier request restore protected content after a failed retry.
    let active = true;
    setRefreshing(true);
    const request = issueKey ? boardInvoke('getBoardItem', { issueKey, handoffId }) : invoke('getPanelData');
    request
      .then(result => { if (active) setData(result); })
      .catch(() => { if (active) setData({ ready: false }); })
      .finally(() => { if (active) setRefreshing(false); });
    return () => { active = false; };
  }, [attempt, issueKey, handoffId]);

  // A conflict or a cancellation may leave a different goal active in Jira.
  // Fetch it again instead of restoring the snapshot used to open the form.
  const closeDraft = () => {
    setEditingDirection(false);
    setDraft(null);
    setError(null);
    setNewDirection(null);
    setAnsweredQuestion(null);
    setData(null);
    refresh();
  };

  // This changes what agents see on their next read. It never submits an
  // answer or closes the question. Reload even if the response went missing.
  const changeImpact = async (handoffId: number, blocksAll: boolean) => {
    if (!data?.ready || !data.canAnswer || refreshing || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setAnsweredQuestion(null);
    setImpactError(null);
    const input = { handoffId, directionVersion: data.direction.version, blocksAll };
    try {
      const result = issueKey
        ? await boardInvoke('changeBoardImpact', { ...input, issueKey })
        : await invoke('changeDecisionImpact', input);
      if (!result.ok) setImpactError(result.message);
    } catch {
      setImpactError('Could not confirm the change. Check the current impact before trying again.');
    } finally {
      submitting.current = false;
      setSaving(false);
      setData(null);
      refresh();
    }
  };

  const submit = async () => {
    if (!draft || submitting.current || newDirection) return;
    submitting.current = true;
    setSaving(true);
    setError(null);
    try {
      const input = {
        handoffId: draft.question.id,
        directionVersion: draft.base.version,
        decision: draft.decision,
        nextStep: draft.nextStep,
      };
      const result = issueKey
        ? await boardInvoke('answerBoardDecision', { ...input, issueKey })
        : await invoke('answerDecision', input);
      if (result.ok) {
        closeDraft();
      } else if (result.error === 'STALE_DIRECTION' && result.direction) {
        // Preserve the draft. Only the developer can adopt the new version.
        setNewDirection(result.direction);
      } else if (result.error === 'NOT_PENDING') {
        // The question already has an answer: from an earlier save that stopped
        // halfway, from a lost response or from another tab. The server stored
        // nothing new and the question is closed. That is not a failure. Leave
        // the form, load the panel again and explain it above the list. The
        // notice is set after closeDraft, which clears any earlier one.
        closeDraft();
        setAnsweredQuestion(draft.question.id);
      } else if (result.error === 'ACCESS_DENIED') {
        // A lead may lose issue access while the form is open. Refresh the
        // permission check before displaying any more protected content.
        // Keep the draft if only the lead changed and the issue is readable.
        setData(null);
        refresh();
        setError(result.message);
      } else {
        setError(result.message);
      }
    } catch {
      setError('Could not confirm the save. Check the issue history before retrying.');
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  if (!data) return <Text>Loading handoffs...</Text>;

  if (!data.ready) {
    return (
      <SectionMessage appearance="warning">
        {card && <Button onClick={card.onClose}>Back to board</Button>}
        <Text>{handoffId
          ? 'This handoff is unavailable. Check the link or your Jira access.'
          : 'Unable to load this issue. Just installed? Setup can take a few minutes. Wait, then try again. Otherwise check your Jira access.'}</Text>
        <Button isDisabled={refreshing} onClick={refresh}>Try again</Button>
      </SectionMessage>
    );
  }

  if (editingDirection && data.canSteer) {
    return (
      <DirectionEditor
        initial={data.direction}
        save={input => invoke('saveDirection', input)}
        onClose={closeDraft}
      />
    );
  }

  if (draft) {
    const direction = newDirection ?? draft.base;
    return (
      <Stack space="space.150">
        <SectionMessage appearance={newDirection ? 'warning' : 'information'}>
          {newDirection && <Text>The direction changed. Review the new goal before sending your draft.</Text>}
          <Text>Direction v{direction.version} · {direction.goal ?? 'No goal set'}</Text>
          <RepositoryLink url={direction.repository_url} />
          {direction.constraints && <Text>{direction.constraints}</Text>}
          {direction.agent_instructions && <Text>{direction.agent_instructions}</Text>}
          {direction.project_success && <Text>Project success · {direction.project_success}</Text>}
          {direction.taste && <Text>Taste · {direction.taste}</Text>}
          {direction.pivot_reason && <Text>{direction.pivot_reason}</Text>}
          {newDirection && (
            <Button onClick={() => {
              setDraft({ ...draft, base: newDirection });
              setNewDirection(null);
            }}>
              Review my draft against v{newDirection.version}
            </Button>
          )}
        </SectionMessage>
        <DecisionForm
          handoff={{ ...draft.question, prePivot: draft.question.directionVersion < direction.version }}
          decision={draft.decision}
          nextStep={draft.nextStep}
          onDecisionChange={decision => setDraft({ ...draft, decision })}
          onNextStepChange={nextStep => setDraft({ ...draft, nextStep })}
          saving={saving}
          needsReview={Boolean(newDirection)}
          error={error}
          onSubmit={submit}
          onCancel={closeDraft}
        />
      </Stack>
    );
  }

  return (
    <Stack space="space.150">
      {card && (
        <Inline alignBlock="center" shouldWrap space="space.150">
          <Button testId="board-back" isDisabled={saving} onClick={card.onClose}>Back to board</Button>
          {card.onShowAll && <Button testId="board-all" isDisabled={saving} onClick={card.onShowAll}>View issue handoffs</Button>}
          <Link href={'/browse/' + card.issueKey}>Open {card.issueKey} in Jira</Link>
        </Inline>
      )}
      {/* Nothing was lost, so this is information and not an error. The notice
          is about the last save only: the next refresh or form clears it. */}
      {answeredQuestion !== null && (
        <SectionMessage
          appearance="information"
          title="An earlier answer is already saved"
          testId="decision-already-answered"
        >
          <Text>
            Question #{answeredQuestion} already had an answer. That answer was kept, and what
            you just sent was not saved.
          </Text>
          <Text>The question is marked done.</Text>
        </SectionMessage>
      )}
      {impactError && (
        <SectionMessage appearance="warning" testId="impact-error">
          <Text>{impactError}</Text>
        </SectionMessage>
      )}
      <DirectionOverview
        focused={handoffId !== undefined}
        contextExpanded={contextExpanded}
        onToggleContext={() => setContextExpanded(open => !open)}
        direction={data.direction}
        handoffs={data.handoffs}
        refreshing={refreshing || saving}
        onChangeImpact={data.canAnswer ? changeImpact : undefined}
        onRefresh={() => {
          setAnsweredQuestion(null);
          setImpactError(null);
          refresh();
        }}
        onSteer={!card && data.canSteer ? () => setEditingDirection(true) : undefined}
        onAnswer={data.canAnswer ? question => {
          setImpactError(null);
          setDraft({ question, base: data.direction, decision: '', nextStep: '' });
        } : undefined}
      />
      {card && data.handoffs.length === 20 && (
        <Text size="small" color="color.text.subtle">
          Showing up to 20 handoffs, prioritizing unresolved work and pending questions. Board counts include all requests.
        </Text>
      )}
    </Stack>
  );
}
