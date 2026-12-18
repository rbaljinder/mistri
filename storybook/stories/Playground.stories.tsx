import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, useSyncExternalStore } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Select } from '@mistriwork/ui/Select.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { AreaChart, BarChart, LineChart } from '@mistriwork/ui/charts.js';
import { Card, EmptyState, Grid, PageHead, Row, SegmentedControl, Skeleton, Stack, Text } from '@mistriwork/ui/primitives.js';
import { THEME_PRESETS } from '../../packages/engine/src/shared/themePresets.js';

export default { title: 'Playground' } satisfies Meta;
const themes = THEME_PRESETS.map((theme) => ({ value: theme.id, label: theme.label }));
const charts = { AreaChart, BarChart, LineChart };
const data = [
  { month: 'Jan', orders: 68 },
  { month: 'Feb', orders: 114 },
  { month: 'Mar', orders: 90 },
  { month: 'Apr', orders: 145 },
  { month: 'May', orders: 120 },
  { month: 'Jun', orders: 172 },
];
const series = [{ key: 'orders', label: 'Orders' }];
const defaults = { title: 'Monthly orders', kind: 'AreaChart', variant: 'elevated', state: 'ready' } as const;
function settings(fragment: string) {
  const fields = new URLSearchParams(fragment.slice(1));
  const kind = fields.get('kind'),
    variant = fields.get('variant'),
    state = fields.get('state');
  return {
    title: fields.get('title')?.trim().slice(0, 48) || defaults.title,
    kind: kind === 'LineChart' || kind === 'BarChart' ? kind : defaults.kind,
    variant: variant === 'default' || variant === 'subtle' ? variant : defaults.variant,
    state: state === 'loading' || state === 'empty' ? state : defaults.state,
  } as const;
}
type Settings = ReturnType<typeof settings>;

// Each pane runs the real Storybook theme decorator on its own document. The fragment carries only display
// options and text. Changing a control leaves the theme loaded and never evaluates code from the editor.
function listen(refresh: () => void) {
  window.addEventListener('hashchange', refresh);
  return () => window.removeEventListener('hashchange', refresh);
}
function ChartExample() {
  const fragment = useSyncExternalStore(
    listen,
    () => window.location.hash,
    () => '',
  );
  const { kind, state, title, variant } = settings(fragment);
  const Chart = charts[kind];
  return (
    <Card title={title} level={2} variant={variant}>
      {state === 'ready' ? (
        <Chart data={data} series={series} xKey="month" height={214} ariaLabel={title} />
      ) : state === 'loading' ? (
        <div role="status" aria-label="Loading orders">
          <Skeleton height={214} />
        </div>
      ) : (
        <EmptyState title="No orders" description="Orders will appear here after the first sale." />
      )}
    </Card>
  );
}

function snippet({ title, kind, state, variant }: Settings) {
  const label = JSON.stringify(title);
  const imports = state === 'ready' ? `import { ${kind} } from '@mistriwork/ui/charts.js';` : '';
  const body =
    state === 'ready'
      ? `<${kind}
        data={[
          ${data.map((row) => JSON.stringify(row)).join(',\n          ')}
        ]}
        series={${JSON.stringify(series)}}
        xKey="month"
        height={214}
        ariaLabel={${label}}
      />`
      : state === 'loading'
        ? '<div role="status" aria-label="Loading orders"><Skeleton height={214} /></div>'
        : '<EmptyState title="No orders" description="Orders will appear here after the first sale." />';
  return `import '@mistriwork/ui/style.css';
import { Card${state === 'ready' ? '' : state === 'loading' ? ', Skeleton' : ', EmptyState'} } from '@mistriwork/ui/primitives.js';
${imports}
export function Orders() {
  return (
    <Card title={${label}} level={2} variant="${variant}">
      ${body}
    </Card>
  );
}`;
}

function Source({ code }: { code: string }) {
  const [notice, setNotice] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setNotice('Copied');
    } catch {
      setNotice('Clipboard unavailable. Select the code below to copy it.');
    }
  }
  return (
    <Card
      title="React code"
      level={2}
      action={
        <Button variant="secondary" onClick={copy}>
          Copy code
        </Button>
      }
    >
      <Stack gap="sm">
        <Text muted>The host supplies the theme. The snippet includes the chart settings and sample data.</Text>
        <span role="status">{notice}</span>
        <pre
          style={{
            margin: 0,
            whiteSpace: 'pre-wrap',
            overflowWrap: 'anywhere',
            fontFamily: 'var(--mono)',
            fontSize: 'var(--text-sm)',
            lineHeight: 1.6,
          }}
        >
          <code>{code}</code>
        </pre>
      </Stack>
    </Card>
  );
}

function PreviewPane({ side, initial, fragment }: { side: string; initial: string; fragment: string }) {
  const [theme, setTheme] = useState(initial);
  const [mode, setMode] = useState('light');
  const src = `./iframe.html?id=playground--example&viewMode=story&globals=look:${theme};mode:${mode}#${fragment}`;
  return (
    <Stack gap="sm">
      <Row justify="between">
        <Select reserve={false} label={side + ' theme'} labelHidden value={theme} onValueChange={setTheme} options={themes} />
        <SegmentedControl
          ariaLabel={side + ' mode'}
          value={mode}
          onValueChange={setMode}
          options={[
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
          ]}
        />
      </Row>
      <iframe
        title={side + ' preview'}
        src={src}
        style={{
          width: '100%',
          height: '24rem',
          border: '1px solid var(--line)',
          borderRadius: 'var(--radius-card)',
          boxSizing: 'border-box',
        }}
      />
    </Stack>
  );
}

function Playground() {
  const [options, setOptions] = useState<Settings>(defaults);
  const [version, setVersion] = useState(0);
  const fragment = new URLSearchParams(options).toString();
  const code = snippet(settings('#' + fragment));
  return (
    <Stack gap="lg">
      <PageHead
        title="Chart playground"
        eyebrow="UI kit"
        subtitle="Compare two themes with the same data, then copy the React component."
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              setOptions(defaults);
              setVersion((v) => v + 1);
            }}
          >
            Reset
          </Button>
        }
      />
      <Card>
        <Grid columns="repeat(auto-fit,minmax(min(100%,14rem),1fr))" gap="md">
          <TextField
            reserve={false}
            label="Title"
            value={options.title}
            onValueChange={(title) => setOptions({ ...options, title: title.slice(0, 48) })}
          />
          <Select
            reserve={false}
            label="Chart"
            value={options.kind}
            onValueChange={(kind) => setOptions({ ...options, kind })}
            options={[
              { label: 'Area', value: 'AreaChart' },
              { label: 'Bar', value: 'BarChart' },
              { label: 'Line', value: 'LineChart' },
            ]}
          />
          <Select
            reserve={false}
            label="Card"
            value={options.variant}
            onValueChange={(variant) => setOptions({ ...options, variant })}
            options={[
              { label: 'Default', value: 'default' },
              { label: 'Elevated', value: 'elevated' },
              { label: 'Subtle', value: 'subtle' },
            ]}
          />
          <Select
            reserve={false}
            label="State"
            value={options.state}
            onValueChange={(state) => setOptions({ ...options, state })}
            options={[
              { label: 'Ready', value: 'ready' },
              { label: 'Loading', value: 'loading' },
              { label: 'Empty', value: 'empty' },
            ]}
          />
        </Grid>
      </Card>
      <Grid key={version} columns="repeat(auto-fit,minmax(min(100%,24rem),1fr))" gap="lg">
        <PreviewPane side="First" initial="workshop" fragment={fragment} />
        <PreviewPane side="Second" initial="lumen" fragment={fragment} />
      </Grid>
      <Source key={code} code={code} />
    </Stack>
  );
}
export const Compare: StoryObj = { render: () => <Playground /> };
export const Example: StoryObj = { render: () => <ChartExample /> };
