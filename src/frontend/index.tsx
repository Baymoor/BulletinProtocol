import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Button, SectionMessage, Stack, Text } from '@forge/react';
import { makeInvoke } from '@forge/bridge';
import type { Direction, PanelData, PanelHandoff, PanelResolvers } from '../contracts';
import DirectionOverview from './DirectionOverview';
import DirectionEditor from './DirectionEditor';
import DecisionForm from './DecisionForm';

interface Draft {
  question: PanelHandoff;
  base: Direction;
  decision: string;
  nextStep: string;
}

const invoke = makeInvoke<PanelResolvers>();

const App = () => {
  const [data, setData] = useState<PanelData | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [editingDirection, setEditingDirection] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newDirection, setNewDirection] = useState<Direction | null>(null);
  // True once the server has refused an answer because the question already has one.
  const [alreadyAnswered, setAlreadyAnswered] = useState(false);
  // A second click can arrive before the first state update is rendered.
  const submitting = useRef(false);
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

  // A conflict or a cancellation may leave a different goal active in Jira.
  // Fetch it again instead of restoring the snapshot used to open the form.
  const closeDraft = () => {
    setEditingDirection(false);
    setDraft(null);
    setError(null);
    setNewDirection(null);
    setAlreadyAnswered(false);
    setData(null);
    refresh();
  };

  const submit = async () => {
    if (!draft || submitting.current || newDirection) return;
    submitting.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await invoke('answerDecision', {
        handoffId: draft.question.id,
        directionVersion: draft.base.version,
        decision: draft.decision,
        nextStep: draft.nextStep,
      });
      if (result.ok) {
        closeDraft();
      } else if (result.error === 'STALE_DIRECTION' && result.direction) {
        // Preserve the draft. Only the developer can adopt the new version.
        setNewDirection(result.direction);
      } else if (result.error === 'NOT_PENDING') {
        // The question already has an answer: from an earlier save that stopped
        // halfway, from a lost response or from another tab. The server stored
        // nothing new and the question is closed. That is not a failure, so keep
        // the text on screen and let the form offer a refresh instead of an error.
        setAlreadyAnswered(true);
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
        <Text>Unable to load this issue. Check your Jira access and app connection.</Text>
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
          {direction.constraints && <Text>{direction.constraints}</Text>}
          {direction.agent_instructions && <Text>{direction.agent_instructions}</Text>}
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
          alreadyAnswered={alreadyAnswered}
          error={error}
          onSubmit={submit}
          onCancel={closeDraft}
          onRefresh={closeDraft}
        />
      </Stack>
    );
  }

  return (
    <DirectionOverview
      direction={data.direction}
      handoffs={data.handoffs}
      refreshing={refreshing}
      onRefresh={refresh}
      onSteer={data.canSteer ? () => setEditingDirection(true) : undefined}
      onAnswer={data.canAnswer ? question => setDraft({
        question, base: data.direction, decision: '', nextStep: '',
      }) : undefined}
    />
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
