import '@mistriwork/ui/style.css';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useRef, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Avatar } from '@mistriwork/ui/Avatar.js';
import { AppShell } from '@mistriwork/ui/views.js';
import { Icon } from '../../packages/kit/src/client/components/Icon.js';
import { AreaChart, BarChart } from '@mistriwork/ui/charts.js';
import {
  Beside,
  Card,
  DescriptionList,
  Drawer,
  EmptyState,
  Heading,
  ItemList,
  ItemRow,
  KpiStrip,
  PageHead,
  Row,
  SegmentedControl,
  Stack,
  StatCard,
  StatusDot,
  Text,
} from '@mistriwork/ui/primitives.js';

export default { title: 'Receivables' } satisfies Meta;

const invoices = [
  { id: 'INV-1042', customer: 'Northline Studio', issued: 'Jun 2', due: 'Jul 2', amount: 4800, service: 'Brand identity' },
  { id: 'INV-1043', customer: 'Haven Supply', issued: 'Jun 4', due: 'Jul 4', amount: 2640, service: 'Product photography' },
  { id: 'INV-1044', customer: 'Atlas Print', issued: 'Jun 6', due: 'Jul 6', amount: 1200, service: 'Catalogue layout' },
];
type Invoice = (typeof invoices)[number];
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const balance = dollars.format(invoices.reduce((sum, invoice) => sum + invoice.amount, 0));
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun'];
const collected = [28400, 36200, 31500, 46100, 40800, 48200];
const billed = [31000, 37300, 34000, 45800, 44000, 53400];

function InvoiceRows({ onOpen }: { onOpen?: (invoice: Invoice) => void }) {
  return invoices.map((invoice) => (
    <ItemRow
      key={invoice.id}
      leading={onOpen && <Avatar name={invoice.customer} size="sm" />}
      onClick={onOpen && (() => onOpen(invoice))}
      title={invoice.customer}
      description={`Due ${invoice.due}`}
      trailing={
        <Text tabular weight="semibold">
          {dollars.format(invoice.amount)}
        </Text>
      }
    />
  ));
}

// The triggering action disappears when the results arrive. Give keyboard users a place to resume.
function focusResults(node: HTMLUListElement | null) {
  node?.focus();
}

function Receivables({ onOpen }: { onOpen?: (invoice: Invoice) => void }) {
  const [period, setPeriod] = useState('six');
  const [compare, setCompare] = useState(false);
  const [upcoming, setUpcoming] = useState(Boolean(onOpen));
  const queue = useRef<HTMLHeadingElement>(null);
  const [focusQueue, setFocusQueue] = useState(false);
  const start = period === 'three' ? -3 : -6;
  const received = collected.slice(start);
  const payments = months.map((month, i) => ({ month, received: collected[i]!, billed: billed[i]! })).slice(start);
  return (
    <Stack gap="lg" data-nx-density="spacious">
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
          icon={<Icon name="wallet" size={16} />}
          value="$48,200"
          delta={{ value: '+18.1%', tone: 'good', against: 'vs May' }}
          trend={collected.slice(start)}
        />
        <StatCard
          label="Invoiced"
          icon={<Icon name="receipt" size={16} />}
          value="$53,400"
          delta={{ value: '+21.4%', tone: 'good', against: 'vs May' }}
          trend={billed.slice(start)}
        />
        <StatCard label="Outstanding" value={balance} icon={<Icon name="file-text" size={16} />} hint="3 open invoices" />
        <StatCard
          label="Average payment time"
          icon={<Icon name="calendar-check" size={16} />}
          value="18"
          secondaryValue="days"
          hint="2 days faster than May"
        />
      </KpiStrip>
      <Beside
        gap="lg"
        stackBelow="48rem"
        rail={
          <Card>
            <Stack gap="md">
              <Heading level={2} ref={queue} tabIndex={-1}>
                {upcoming ? 'Due this week' : 'Overdue'}
              </Heading>
              <ItemList
                ref={focusQueue ? focusResults : undefined}
                tabIndex={-1}
                flush
                ariaLabel="Next payments"
                empty={
                  <EmptyState
                    compact
                    icon={<Icon name="check-circle" size={22} />}
                    title="No overdue invoices"
                    description="Three invoices are due in the next seven days."
                    action={
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setFocusQueue(true);
                          setUpcoming(true);
                        }}
                      >
                        View upcoming invoices
                      </Button>
                    }
                  />
                }
              >
                {upcoming && <InvoiceRows onOpen={onOpen} />}
              </ItemList>
              {upcoming && (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setUpcoming(false);
                    queue.current?.focus();
                  }}
                >
                  {onOpen ? 'Check overdue invoices' : 'Back to overdue'}
                </Button>
              )}
            </Stack>
          </Card>
        }
      >
        <Card variant="elevated">
          <Stack gap="md">
            <Row justify="between" align="baseline">
              <Heading level={2}>{compare ? 'Payments and invoices' : 'Payments received'}</Heading>
              <Text tabular weight="semibold" aria-live="polite">
                {dollars.format(received.reduce((sum, value) => sum + value, 0))} · {months.at(start)}–Jun
              </Text>
            </Row>
            {compare ? (
              <BarChart
                data={payments}
                xKey="month"
                height={224}
                formatValue={dollars.format}
                ariaLabel="Payments and billings by month"
                series={[
                  { key: 'received', label: 'Received' },
                  { key: 'billed', label: 'Invoiced' },
                ]}
              />
            ) : (
              <AreaChart
                data={payments}
                xKey="month"
                series={[{ key: 'received', label: 'Received' }]}
                formatValue={dollars.format}
                height={224}
                ariaLabel="Payments by month"
              />
            )}
            <Row>
              <Button
                variant="secondary"
                aria-pressed={compare}
                onClick={() => setCompare(!compare)}
                leadingIcon={<Icon name="chart-bar" size={16} />}
              >
                Compare with invoices
              </Button>
            </Row>
          </Stack>
        </Card>
      </Beside>
    </Stack>
  );
}

export const Overview: StoryObj = { render: () => <Receivables /> };

function InvoiceSearch({ onOpen }: { onOpen?: (invoice: Invoice) => void }) {
  const [filtered, setFiltered] = useState(!onOpen);
  const [focusList, setFocusList] = useState(false);
  return (
    <Stack gap="lg">
      <PageHead
        title="Invoices"
        eyebrow="Finance"
        meta={filtered ? 'Overdue · June 2026' : 'All open invoices'}
        actions={
          onOpen && (
            <SegmentedControl
              ariaLabel="Payment status"
              value={filtered ? 'late' : 'open'}
              onValueChange={(value) => {
                setFocusList(false);
                setFiltered(value === 'late');
              }}
              options={[
                { value: 'open', label: 'Open' },
                { value: 'late', label: 'Overdue' },
              ]}
            />
          )
        }
      />
      <Card>
        {filtered ? (
          <EmptyState
            icon={<Icon name="receipt" size={24} />}
            headingLevel={2}
            title="No invoices match these filters"
            description="Remove the date and payment filters to see all open invoices."
            action={
              <Button
                variant="primary"
                onClick={() => {
                  setFocusList(true);
                  setFiltered(false);
                }}
              >
                Clear filters
              </Button>
            }
          />
        ) : (
          <ItemList flush ariaLabel="Open invoices" ref={focusList ? focusResults : undefined} tabIndex={-1}>
            <InvoiceRows onOpen={onOpen} />
          </ItemList>
        )}
      </Card>
    </Stack>
  );
}

export const FilteredList: StoryObj = { render: () => <InvoiceSearch /> };

function FinanceWorkspace() {
  const [page, setPage] = useState('overview');
  const [invoice, setInvoice] = useState<Invoice>();
  const pages = [
    { id: 'overview', label: 'Overview', icon: <Icon name="chart-line" size={18} /> },
    { id: 'invoices', label: 'Invoices', count: invoices.length, icon: <Icon name="receipt" size={18} /> },
  ];
  return (
    <AppShell
      layout="workspace"
      sidebarProps={{
        workspaces: [{ id: 'studio', name: 'Forma', monogram: 'F' }],
        items: pages,
        activeItemId: page,
        onSelectItem: setPage,
        user: { name: 'Mira Patel', role: 'Finance lead' },
      }}
      breadcrumbs={[{ label: 'Finance' }, { label: pages.find((item) => item.id === page)?.label, current: true }]}
    >
      {page === 'overview' ? <Receivables onOpen={setInvoice} /> : <InvoiceSearch onOpen={setInvoice} />}
      <Drawer
        open={Boolean(invoice)}
        onOpenChange={(open) => {
          if (!open) setInvoice(undefined);
        }}
        title={invoice?.id ?? 'Invoice'}
      >
        {invoice && (
          <Stack gap="lg">
            <Row>
              <Avatar name={invoice.customer} />
              <Heading level={2}>{invoice.customer}</Heading>
            </Row>
            <Card variant="subtle">
              <StatCard label="Balance due" value={dollars.format(invoice.amount)} hint={`Due ${invoice.due}, 2026`} />
            </Card>
            <DescriptionList
              columns={1}
              items={[
                { label: 'Status', value: <StatusDot tone="info">Open</StatusDot> },
                { label: 'Service', value: invoice.service },
                { label: 'Issued', value: `${invoice.issued}, 2026` },
                { label: 'Payment terms', value: 'Net 30' },
              ]}
            />
          </Stack>
        )}
      </Drawer>
    </AppShell>
  );
}

export const Workspace: StoryObj = { parameters: { shell: true }, render: () => <FinanceWorkspace /> };
