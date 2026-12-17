import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { AreaChart } from '@mistriwork/ui/charts.js';
import {
  Beside,
  EmptyState,
  Heading,
  ItemList,
  ItemRow,
  KpiStrip,
  PageHead,
  SegmentedControl,
  Stack,
  StatCard,
  Text,
} from '@mistriwork/ui/primitives.js';

export default { title: 'Receivables' } satisfies Meta;

const invoices = [
  { customer: 'Northline Studio', due: 'Jul 2', amount: '$4,800' },
  { customer: 'Haven Supply', due: 'Jul 4', amount: '$2,640' },
  { customer: 'Atlas Print', due: 'Jul 6', amount: '$1,200' },
];
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];
const collected = [28400, 36200, 31500, 46100, 40800, 48200];
const billed = [31000, 37300, 34000, 45800, 44000, 53400];

function InvoiceRows() {
  return invoices.map((invoice) => (
    <ItemRow
      key={invoice.customer}
      title={invoice.customer}
      description={invoice.due}
      trailing={
        <Text tabular weight="semibold">
          {invoice.amount}
        </Text>
      }
    />
  ));
}

// The triggering action disappears when the results arrive. Give keyboard users a place to resume.
function focusResults(node: HTMLUListElement | null) {
  node?.focus();
}

function Receivables() {
  const [period, setPeriod] = useState('six');
  const [upcoming, setUpcoming] = useState(false);
  const queue = useRef<HTMLHeadingElement>(null);
  const start = period === 'three' ? -3 : -6;
  return (
    <Stack gap="lg">
      <PageHead
        eyebrow="Finance"
        title="Receivables"
        subtitle="Invoice balances as of June 30, 2026"
        actions={
          <SegmentedControl
            ariaLabel="Chart period"
            value={period}
            onValueChange={setPeriod}
            options={[
              { value: 'three', label: '3 months' },
              { value: 'six', label: '6 months' },
            ]}
          />
        }
      />
      <KpiStrip columns={4} ariaLabel="June balances">
        <StatCard
          label="Collected"
          value="$48,200"
          delta={{ value: '+18.1%', tone: 'good', against: 'vs May' }}
          trend={collected.slice(start)}
        />
        <StatCard
          label="Invoiced"
          value="$53,400"
          delta={{ value: '+21.4%', tone: 'good', against: 'vs May' }}
          trend={billed.slice(start)}
        />
        <StatCard label="Outstanding" value="$8,640" hint="3 open invoices" />
        <StatCard label="Average payment time" value="18" secondaryValue="days" hint="2 days faster than May" />
      </KpiStrip>
      <Beside
        gap="xl"
        stackBelow="48rem"
        rail={
          <Stack gap="md">
            <Heading level={2} ref={queue} tabIndex={-1}>
              {upcoming ? 'Due this week' : 'Overdue'}
            </Heading>
            <ItemList
              ref={focusResults}
              tabIndex={-1}
              flush
              ariaLabel="Next payments"
              empty={
                <EmptyState
                  compact
                  title="No overdue invoices"
                  description="Three invoices are due in the next seven days."
                  action={
                    <Button variant="secondary" onClick={() => setUpcoming(true)}>
                      View upcoming invoices
                    </Button>
                  }
                />
              }
            >
              {upcoming && <InvoiceRows />}
            </ItemList>
            {upcoming && (
              <Button
                variant="ghost"
                onClick={() => {
                  setUpcoming(false);
                  queue.current?.focus();
                }}
              >
                Back to overdue
              </Button>
            )}
          </Stack>
        }
      >
        <Stack gap="md">
          <Heading level={2}>Payments received</Heading>
          <AreaChart
            data={months.map((month, i) => ({ month, received: collected[i]! })).slice(start)}
            xKey="month"
            series={[{ key: 'received', label: 'Received ($)' }]}
            height={224}
          />
        </Stack>
      </Beside>
    </Stack>
  );
}

export const Overview: StoryObj = { render: () => <Receivables /> };

function InvoiceSearch() {
  const [filtered, setFiltered] = useState(true);
  return (
    <Stack gap="lg">
      <PageHead title="Invoices" eyebrow="Finance" meta={filtered ? 'Overdue · June 2026' : 'All open invoices'} />
      {filtered ? (
        <EmptyState
          headingLevel={2}
          title="No invoices match these filters"
          description="Remove the date and payment filters to see all open invoices."
          action={
            <Button variant="primary" onClick={() => setFiltered(false)}>
              Clear filters
            </Button>
          }
        />
      ) : (
        <ItemList flush ariaLabel="Open invoices" ref={focusResults} tabIndex={-1}>
          <InvoiceRows />
        </ItemList>
      )}
    </Stack>
  );
}

export const FilteredList: StoryObj = { render: () => <InvoiceSearch /> };
