import { StackedBarChart } from '@mistriwork/ui/charts.js';
import { Card, Stack, Text } from '@mistriwork/ui/primitives.js';
import { Icon } from '../../../packages/kit/src/client/components/Icon.js';
import type { Entry, Workspace } from './data.js';
export function Overview({
  app,
  chart,
  items,
  progress,
  done,
  drill,
}: {
  app: Workspace;
  chart: { group: string; pending: number; complete: number }[];
  items: Entry[];
  progress: number;
  done: Set<string>;
  drill: (group: string) => void;
}) {
  return (
    <Card variant="elevated" title={app.metric + ' by ' + app.groupBy.toLowerCase()} level={2} description="All records">
      <Stack gap="md">
        <StackedBarChart
          data={chart}
          xKey="group"
          series={[
            { key: 'pending', label: app.pending },
            { key: 'complete', label: app.complete },
          ]}
          formatValue={app.format}
          height={190}
          ariaLabel={app.metric + ' by ' + app.groupBy.toLowerCase()}
        />
        <div className="ws-legend">
          {chart.map((c) => (
            <button type="button" key={c.group} onClick={() => drill(c.group)}>
              <span>{c.group}</span>
              <strong>{app.format(c.pending + c.complete)}</strong>
              <Icon name="arrow-right" size={14} />
            </button>
          ))}
        </div>
        <Text size="sm" muted>
          {items.length - done.size} remaining · {progress}% complete
        </Text>
      </Stack>
    </Card>
  );
}
