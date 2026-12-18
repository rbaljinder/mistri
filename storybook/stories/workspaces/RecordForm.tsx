import { useEffect, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { TextField, MoneyField } from '@mistriwork/ui/TextField.js';
import { DateField } from '@mistriwork/ui/DateField.js';
import { FileField } from '@mistriwork/ui/FileField.js';
import { Alert, DescriptionList, DropdownMenu, Heading, NumberInput, Stack, Text } from '@mistriwork/ui/primitives.js';
import { Icon } from '../../../packages/kit/src/client/components/Icon.js';
import { type Entry, type Workspace, crm, analytics, appointments, inventory, finance, sites, clock } from './data.js';
export type Draft = { original: Entry; entry: Entry; amount: string; when: string; duration: string };
export function draftFor(entry: Entry): Draft {
  return {
    original: entry,
    entry,
    amount: String(entry.value),
    when: entry.date + ' ' + clock(entry.start),
    duration: String(entry.end - entry.start),
  };
}
function ImagePreview({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url ? <img className="ws-preview" src={url} alt={file.name} /> : null;
}
export function RecordForm({
  value,
  app,
  dirty,
  onChange,
  onSave,
  onCancel,
}: {
  value: Draft;
  app: Workspace;
  dirty: boolean;
  onChange: (d: Draft) => void;
  onSave: (item: Entry) => void;
  onCancel: () => void;
}) {
  const { entry: draft, amount, when, duration } = value;
  const [error, setError] = useState('');
  const [review, setReview] = useState(false);
  const [over, setOver] = useState(false);
  function update(patch: Partial<Draft>) {
    setError('');
    onChange({ ...value, ...patch });
  }
  const patch = (next: Partial<Entry>) => update({ entry: { ...draft, ...next } });
  const attach = (file?: File) => patch({ file });
  const money = app === finance || app === crm || app === analytics;
  const [date = '', time = ''] = when.split(/[ T]/);
  const start = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const end = start + Number(duration);
  function validate() {
    const stamp = new Date(date + 'T00:00:00Z');
    if (!draft.name.trim() || !draft.group.trim() || !draft.owner.trim())
      return 'Enter a name, owner and ' + app.groupBy.toLowerCase() + '.';
    if (
      !/^\d+(?:\.\d+)?$/.test(amount.trim()) ||
      !Number.isFinite(+amount) ||
      +amount <= 0 ||
      (app === inventory && !Number.isInteger(+amount))
    )
      return app === inventory ? 'Enter a whole number of units.' : 'Enter a positive value.';
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !Number.isFinite(stamp.getTime()) || stamp.toISOString().slice(0, 10) !== date)
      return 'Enter a valid date and time.';
    if (!Number.isInteger(+duration) || +duration < 1 || end > 1440) return 'Enter a duration in minutes that ends by midnight.';
    return '';
  }
  const problem = validate();
  const field = (key: 'name' | 'owner' | 'group' | 'note', label: string) => (
    <TextField label={label} value={draft[key]} reserve={false} onValueChange={(v) => patch({ [key]: v })} />
  );
  return (
    <form
      className="ws-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (problem) return setError(problem);
        onSave({
          ...draft,
          name: draft.name.trim(),
          owner: draft.owner.trim(),
          group: draft.group.trim(),
          value: +amount,
          date,
          start,
          end,
        });
      }}
    >
      <Stack gap="md">
        <div className="ws-banner">
          <Icon name={app.icon} size={22} />
          <Stack gap="xs">
            <Heading level={2}>{review ? 'Review changes' : app.title}</Heading>
            <Text size="sm" muted>
              {dirty ? 'Draft saved in this tab until reload' : 'Details and schedule'}
            </Text>
          </Stack>
        </div>
        {review ? (
          <DescriptionList
            columns={1}
            items={[
              { label: 'Name', value: draft.name },
              ...(draft.contact ? [{ label: 'Primary contact', value: draft.contact }] : []),
              { label: 'Owner', value: draft.owner },
              { label: app.groupBy, value: draft.group },
              { label: app.metric, value: app.format(+amount) },
              { label: 'When', value: when + ' – ' + clock(end) },
              { label: 'Site', value: draft.site },
              { label: 'Notes', value: draft.note || 'None' },
              { label: 'Attachment', value: draft.file?.name ?? 'None' },
            ]}
          />
        ) : (
          <>
            {field('name', 'Name')}
            {(app === crm || app === analytics) && (
              <TextField
                label="Primary contact"
                value={draft.contact ?? ''}
                onValueChange={(contact) => patch({ contact })}
                reserve={false}
              />
            )}
            <div className="ws-fields">
              {field('owner', 'Owner')}
              {field('group', app.groupBy)}
            </div>
            {app !== appointments &&
              (money ? (
                <MoneyField label={app.metric} value={amount} reserve={false} onValueChange={(v) => update({ amount: v })} />
              ) : (
                <NumberInput label={app.metric} min={0} value={amount} onStringValueChange={(v) => update({ amount: v })} />
              ))}
            <Heading level={3}>Schedule</Heading>
            <DateField label="Scheduled for" withTime value={when} onValueChange={(v) => update({ when: v })} />
            <div className="ws-fields">
              <NumberInput
                label="Minutes"
                value={duration}
                step={15}
                min={1}
                max={1440}
                onStringValueChange={(v) => update({ duration: v })}
              />
              <DropdownMenu
                ariaLabel="Site"
                trigger={
                  <Button variant="secondary" type="button" trailingIcon={<Icon name="caret-down" />}>
                    {draft.site}
                  </Button>
                }
                items={sites.map((site) => ({ label: site, onSelect: () => patch({ site }) }))}
              />
            </div>
            <Text muted size="sm">
              {problem ? 'Bookings must finish by midnight.' : 'Ends at ' + clock(end) + ' · ' + draft.site}
            </Text>
            {field('note', 'Notes')}
            <div
              className="ws-drop"
              data-over={over || undefined}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setOver(false);
                if (e.dataTransfer.files.length !== 1) return setError('Drop one file at a time.');
                attach(e.dataTransfer.files[0]);
              }}
            >
              <FileField label="Drop or choose a file" value={draft.file ?? null} onValueChange={(file) => attach(file ?? undefined)} />
              {draft.file && (
                <>
                  {/^image\/(png|jpeg|gif|webp|avif)$/.test(draft.file.type) && <ImagePreview file={draft.file} />}
                  <Text size="sm">
                    {draft.file.name} · {Math.ceil(draft.file.size / 1024)} KB
                  </Text>
                  <Button variant="ghost" type="button" onClick={() => attach()}>
                    Remove attachment
                  </Button>
                </>
              )}
              <Text size="sm" muted>
                Local preview only
              </Text>
            </div>
          </>
        )}
        {error && (
          <div role="alert">
            <Alert tone="critical" title={error} />
          </div>
        )}
        <div className="ws-form-actions">
          <Button variant="primary" type="submit">
            Save record
          </Button>
          <Button type="button" variant="secondary" onClick={() => (problem ? setError(problem) : setReview(!review))}>
            {review ? 'Back' : 'Review'}
          </Button>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </Stack>
    </form>
  );
}
