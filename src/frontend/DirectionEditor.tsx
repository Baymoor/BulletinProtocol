import { useRef, useState } from 'react';
import type { Direction, SaveDirectionInput, SaveDirectionResult } from '../contracts';
import DirectionForm from './DirectionForm';

interface DirectionEditorProps {
  initial: Direction;
  copyFrom?: Direction;
  save: (input: SaveDirectionInput) => Promise<SaveDirectionResult>;
  onClose: () => void;
}

// Keep the edit separate from the latest server value. Opening a form takes
// one snapshot. A later render must never silently move that draft to a new
// version, even if the parent panel has refreshed in the meantime.
export default function DirectionEditor({ initial, copyFrom = initial, save, onClose }: DirectionEditorProps) {
  const [draft, setDraft] = useState<SaveDirectionInput>(() => ({
    // History supplies editable text only. Publishing must still compete
    // against the version that was active when the draft was opened.
    baseVersion: initial.version,
    goal: copyFrom.goal ?? '',
    // Send an explicit empty value when the lead clears the link or
    // restores a direction that had no repository.
    repositoryUrl: copyFrom.repository_url ?? '',
    constraints: copyFrom.constraints ?? '',
    agentInstructions: copyFrom.agent_instructions ?? '',
    projectSuccess: copyFrom.project_success ?? '',
    taste: copyFrom.taste ?? '',
    // A previous pivot explains the old goal, not the change being proposed.
    pivotReason: '',
  }));
  const [conflict, setConflict] = useState<Direction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);

  function edit(field: Exclude<keyof SaveDirectionInput, 'baseVersion'>, value: string) {
    if (inFlight.current) return;
    setDraft(previous => ({ ...previous, [field]: value }));
    setError(null);
  }

  function review() {
    if (!conflict || inFlight.current) return;
    // Keep every typed field. The developer still has to press Save after
    // reviewing the current version. A further pivot will conflict again.
    setDraft(previous => ({ ...previous, baseVersion: conflict.version }));
    setConflict(null);
    setError(null);
  }

  async function submit() {
    // The ref covers a second click before the saving state is rendered.
    if (conflict || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await save(draft);
      if (result.ok) {
        onClose();
      } else if (result.error === 'STALE_DIRECTION' && result.direction) {
        setConflict(result.direction);
      } else {
        setError(result.message);
      }
    } catch {
      setError('Could not confirm the save. Your draft is still here. Check the current goal before retrying.');
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return (
    <DirectionForm
      {...draft}
      onGoalChange={value => edit('goal', value)}
      onRepositoryUrlChange={value => edit('repositoryUrl', value)}
      onConstraintsChange={value => edit('constraints', value)}
      onAgentInstructionsChange={value => edit('agentInstructions', value)}
      onProjectSuccessChange={value => edit('projectSuccess', value)}
      onTasteChange={value => edit('taste', value)}
      onPivotReasonChange={value => edit('pivotReason', value)}
      saving={saving}
      error={error}
      conflict={conflict}
      onReview={review}
      onSubmit={submit}
      onCancel={() => { if (!inFlight.current) onClose(); }}
    />
  );
}
