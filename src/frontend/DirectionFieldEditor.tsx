// GPT-6 (Codex), 22 December 2026.
import { useState } from 'react';
import { Button, ErrorMessage, HelperMessage, Inline, Label, Stack, Text, TextArea } from '@forge/react';
import { DIRECTION_LIMITS } from '../contracts';

interface FieldProps {
  id: string;
  name: keyof typeof DIRECTION_LIMITS;
  label: string;
  value: string;
  onChange: (value: string) => void;
  saving: boolean;
  error: string | null;
  placeholder?: string;
  question?: string;
}

function readEventValue(event: { target?: { value?: unknown } } | undefined): string {
  return typeof event?.target?.value === 'string' ? event.target.value : '';
}

// Each field remembers its own layout for this draft. The editor always owns
// one string, so switching views never changes the draft or its version.
export default function DirectionFieldEditor({
  id, name, label, value, onChange, saving, error, placeholder, question,
}: FieldProps) {
  const [listMode, setListMode] = useState(false);
  const required = name === 'goal' || name === 'pivotReason';
  const inputId = id + '-input';
  const labelId = id + '-label';

  // An empty string gives one blank row. Keep blank lines, indentation and
  // Markdown markers as typed. A pasted multiline list becomes separate rows.
  const lines = listMode ? value.split(/\r\n?|\n/) : [];
  function changeLine(index: number, text: string) {
    if (saving) return;
    const updated = [...lines];
    updated[index] = text;
    onChange(updated.join('\n'));
  }

  function removeLine(index: number) {
    if (saving) return;
    onChange(lines.filter((_, position) => position !== index).join('\n'));
  }

  return (
    <Stack space="space.050">
      <Inline alignBlock="center" spread="space-between" shouldWrap>
        <Label id={labelId} labelFor={listMode ? id + '-line-1' : inputId}>
          {label}{required ? ' *' : ' (optional)'}
        </Label>
        {name !== 'goal' && (
          <Button type="button" appearance="subtle" spacing="compact" testId={id + '-toggle'}
            isDisabled={saving} onClick={() => setListMode(!listMode)}>
            {listMode ? 'Use one box' : 'Edit as list'}
          </Button>
        )}
      </Inline>
      {question && <Text size="small">{question}</Text>}
      {listMode ? (
        <Stack space="space.075">
          {lines.map((line, index) => {
            const rowId = id + '-line-' + (index + 1);
            return (
              <Inline key={rowId} space="space.075" alignBlock="start">
                <Stack grow="fill">
                  <TextArea
                    id={rowId} testId={rowId} name={rowId} aria-labelledby={labelId}
                    value={line} onChange={event => changeLine(index, readEventValue(event))}
                    minimumRows={1} resize="vertical" isCompact
                    isDisabled={saving} isInvalid={Boolean(error)} aria-invalid={Boolean(error)}
                    placeholder={label + ' · line ' + (index + 1)}
                  />
                </Stack>
                <Button type="button" appearance="subtle" spacing="compact" testId={rowId + '-remove'}
                  isDisabled={saving || value === ''} onClick={() => removeLine(index)}>
                  − Remove
                </Button>
              </Inline>
            );
          })}
          <Inline>
            <Button type="button" spacing="compact" testId={id + '-add'} isDisabled={saving}
              onClick={() => changeLine(lines.length, '')}>
              + Add line
            </Button>
          </Inline>
        </Stack>
      ) : (
        <TextArea
          id={inputId} testId={inputId} name={name} value={value}
          onChange={event => { if (!saving) onChange(readEventValue(event)); }}
          minimumRows={question || name === 'pivotReason' ? 2 : 3} resize="vertical"
          isRequired={required} isDisabled={saving} placeholder={placeholder}
          isInvalid={Boolean(error)} aria-invalid={Boolean(error)}
        />
      )}
      {error ? (
        <ErrorMessage testId={id + '-error'}>{error}</ErrorMessage>
      ) : (
        <HelperMessage testId={id + '-helper'}>
          {required ? 'Required. ' : 'Optional. '}{value.trim().length}/{DIRECTION_LIMITS[name]} characters.
        </HelperMessage>
      )}
    </Stack>
  );
}
