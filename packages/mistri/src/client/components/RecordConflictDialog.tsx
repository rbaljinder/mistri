/**
 * 3-way field-level conflict diff & merge dialog rendered when a record save
 * fails with HTTP 409 (optimistic concurrency conflict).
 *
 * Uses `@mistriwork/ui` `Modal` and `Button` primitives and reads every word
 * from the copy catalog so themes, control kits, and translations stay aligned.
 */
import { useEffect, useMemo, useState } from 'react';
import type { RecordConflictDialogProps } from '@mistriwork/kit/client/shellMode.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import {
  buildMergedRecordPayload,
  computeRecordFieldDiffs,
  formatConflictValue,
  type ConflictResolutionChoice,
} from '../recordConflictModel.js';
import { say } from '../copy/record/components/RecordConflictDialog.js';
import './RecordConflictDialog.css';

const isEmptyValue = (value: unknown): boolean => value === null || value === undefined || value === '';

export function RecordConflictDialog({
  tableName,
  base,
  yours,
  theirs,
  fieldLabels,
  versionColumn,
  latestVersion,
  saving = false,
  error,
  onApply,
  onCancel,
}: RecordConflictDialogProps) {
  const diffResult = useMemo(
    () =>
      computeRecordFieldDiffs(base, yours, theirs, fieldLabels, {
        ignoreFields: versionColumn ? [versionColumn] : undefined,
      }),
    [base, yours, theirs, fieldLabels, versionColumn],
  );

  const [choices, setChoices] = useState<Record<string, ConflictResolutionChoice>>(() =>
    Object.fromEntries(diffResult.conflicts.map((diff) => [diff.field, 'yours' as const])),
  );

  // Keep choices aligned when a newer server conflict refreshes `theirs` in place.
  useEffect(() => {
    setChoices((prev) => {
      const next: Record<string, ConflictResolutionChoice> = {};
      for (const diff of diffResult.conflicts) {
        next[diff.field] = prev[diff.field] ?? 'yours';
      }
      return next;
    });
  }, [diffResult.conflicts]);

  const setFieldChoice = (field: string, choice: ConflictResolutionChoice) => {
    setChoices((prev) => ({ ...prev, [field]: choice }));
  };

  const setAllChoices = (choice: ConflictResolutionChoice) => {
    setChoices(Object.fromEntries(diffResult.conflicts.map((diff) => [diff.field, choice])));
  };

  const handleApply = () => {
    const resolution = buildMergedRecordPayload(diffResult, choices, {
      theirs,
      versionColumn,
      latestVersion,
    });
    void onApply(resolution);
  };

  const autoMergedFields = useMemo(
    () => [...diffResult.autoYours, ...diffResult.autoTheirs],
    [diffResult.autoYours, diffResult.autoTheirs],
  );
  const autoMergedSummary = useMemo(() => {
    if (!autoMergedFields.length) return null;
    const labels = autoMergedFields.map((diff) => diff.label).join(', ');
    return say('autoMergedSummary', { count: autoMergedFields.length, fields: labels });
  }, [autoMergedFields]);

  const emptyWord = say('emptyValue');
  const subtitle =
    latestVersion !== undefined && latestVersion !== null && latestVersion !== ''
      ? say('subtitleVersion', { table: tableName, version: String(latestVersion) })
      : say('subtitle', { table: tableName });

  return (
    <Modal className="record-conflict-modal" size="lg" onClose={onCancel} closeDisabled={saving} ariaLabel={say('title')}>
      <div className="record-conflict-head">
        <h2 className="record-conflict-title">{say('title')}</h2>
        <p className="record-conflict-subtitle">{subtitle}</p>
      </div>

      {diffResult.hasConflicts ? (
        <div className="record-conflict-toolbar">
          <div className="record-conflict-summary">
            <span className="record-conflict-count">{say('conflictCount', { count: diffResult.conflicts.length })}</span>
            {autoMergedSummary && (
              <>
                <span className="record-conflict-sep" aria-hidden="true">
                  ·
                </span>
                <span className="record-conflict-auto-summary">{autoMergedSummary}</span>
              </>
            )}
          </div>
          <div className="record-conflict-bulk">
            <Button variant="outline" size="sm" disabled={saving} onClick={() => setAllChoices('yours')}>
              {say('keepAllMine')}
            </Button>
            <Button variant="outline" size="sm" disabled={saving} onClick={() => setAllChoices('theirs')}>
              {say('takeAllTheirs')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="record-conflict-note">{say('noFieldConflicts')}</p>
      )}

      <div className="record-conflict-body">
        {diffResult.conflicts.length > 0 && (
          <div className="record-conflict-list" data-conflict-list="">
            {diffResult.conflicts.map((diff) => {
              const choice = choices[diff.field] ?? 'yours';
              return (
                <div key={diff.field} className="record-conflict-field" data-conflict-field={diff.field}>
                  <div className="record-conflict-field-head">
                    <span className="record-conflict-field-label">{diff.label}</span>
                    <div className="record-conflict-choices" role="group" aria-label={say('fieldChoiceGroup', { field: diff.label })}>
                      <Button
                        variant={choice === 'yours' ? 'primary' : 'outline'}
                        size="sm"
                        aria-pressed={choice === 'yours'}
                        disabled={saving}
                        onClick={() => setFieldChoice(diff.field, 'yours')}
                      >
                        {say('keepMine')}
                      </Button>
                      <Button
                        variant={choice === 'theirs' ? 'primary' : 'outline'}
                        size="sm"
                        aria-pressed={choice === 'theirs'}
                        disabled={saving}
                        onClick={() => setFieldChoice(diff.field, 'theirs')}
                      >
                        {say('takeTheirs')}
                      </Button>
                    </div>
                  </div>
                  <div className="record-conflict-field-body">
                    <div className="record-conflict-values">
                      <div
                        className={`record-conflict-card${choice === 'yours' ? ' is-selected' : ''}`}
                        data-conflict-side="yours"
                        data-selected={choice === 'yours' ? 'true' : 'false'}
                        onClick={() => {
                          if (!saving) setFieldChoice(diff.field, 'yours');
                        }}
                      >
                        <div className="record-conflict-card-head">
                          <span className="record-conflict-card-label">{say('yourValue')}</span>
                          <span className={`record-conflict-check${choice === 'yours' ? ' is-selected' : ''}`} aria-hidden="true">
                            {choice === 'yours' && (
                              <svg viewBox="0 0 12 12" width="10" height="10" focusable="false">
                                <path
                                  d="M2.5 6.2 4.9 8.6 9.5 3.6"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.8"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            )}
                          </span>
                        </div>
                        <span className={`record-conflict-card-value${isEmptyValue(diff.yours) ? ' is-empty' : ''}`}>
                          {formatConflictValue(diff.yours, emptyWord)}
                        </span>
                      </div>
                      <div
                        className={`record-conflict-card${choice === 'theirs' ? ' is-selected' : ''}`}
                        data-conflict-side="theirs"
                        data-selected={choice === 'theirs' ? 'true' : 'false'}
                        onClick={() => {
                          if (!saving) setFieldChoice(diff.field, 'theirs');
                        }}
                      >
                        <div className="record-conflict-card-head">
                          <span className="record-conflict-card-label">{say('latestSavedValue')}</span>
                          <span className={`record-conflict-check${choice === 'theirs' ? ' is-selected' : ''}`} aria-hidden="true">
                            {choice === 'theirs' && (
                              <svg viewBox="0 0 12 12" width="10" height="10" focusable="false">
                                <path
                                  d="M2.5 6.2 4.9 8.6 9.5 3.6"
                                  fill="none"
                                  stroke="currentColor"
                                  strokeWidth="1.8"
                                  strokeLinecap="round"
                                  strokeLinejoin="round"
                                />
                              </svg>
                            )}
                          </span>
                        </div>
                        <span className={`record-conflict-card-value${isEmptyValue(diff.theirs) ? ' is-empty' : ''}`}>
                          {formatConflictValue(diff.theirs, emptyWord)}
                        </span>
                      </div>
                    </div>
                    <div className="record-conflict-original" data-conflict-side="base">
                      <span className="record-conflict-original-label">{say('originalValue')}:</span>
                      <span className="record-conflict-original-value">{formatConflictValue(diff.base, emptyWord)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {diffResult.autoYours.length > 0 && (
          <div className="record-conflict-auto" data-conflict-auto="yours">
            <h3 className="record-conflict-auto-heading">{say('autoYoursHeading')}</h3>
            <dl className="record-conflict-auto-list">
              {diffResult.autoYours.map((diff) => (
                <div key={diff.field} className="record-conflict-auto-row">
                  <dt>{diff.label}</dt>
                  <dd>{formatConflictValue(diff.yours, emptyWord)}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {diffResult.autoTheirs.length > 0 && (
          <div className="record-conflict-auto" data-conflict-auto="theirs">
            <h3 className="record-conflict-auto-heading">{say('autoTheirsHeading')}</h3>
            <dl className="record-conflict-auto-list">
              {diffResult.autoTheirs.map((diff) => (
                <div key={diff.field} className="record-conflict-auto-row">
                  <dt>{diff.label}</dt>
                  <dd>{formatConflictValue(diff.theirs, emptyWord)}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>

      {error && (
        <p className="record-conflict-error" role="alert">
          {error}
        </p>
      )}

      <div className="record-conflict-footer">
        <Button variant="outline" disabled={saving} onClick={onCancel}>
          {say('common.cancel')}
        </Button>
        <Button variant="primary" loading={saving} loadingLabel={say('saving')} onClick={handleApply}>
          {say('applyAndSave')}
        </Button>
      </div>
    </Modal>
  );
}
