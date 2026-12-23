/**
 * `@mistriwork/mistri/ui` held to what it promises: the names the served module offers
 * are exactly the SDK's, the kit draws in the looks' own classes without the
 * walk's globals, a value renderer never makes a cell wait and never takes a
 * column down with it, and the fixture host answers a declared read as the
 * planner would.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as ui from './index.js';
import * as primitives from './primitives.js';
import * as charts from './charts.js';
import * as views from './views.js';
import * as page from './page.js';
import { Dropdown, Tabs } from '@mistriwork/ui';
import { SplitListDetail } from '../SplitListDetail.js';
import { UI_EXPORTS } from '../../../shared/uiSdk.js';
import { Card, Meter, StatCard, Table, Value } from './index.js';
import { UiHostContext, type UiHost } from './context.js';
import { fixtures, renderSection, renderValue } from './testing.js';
import { FixtureSection } from './fixture.js';
import { useMessage, useRecord, useRows } from './hooks.js';
import { sayAppMessage } from './appMessage.js';

describe('the SDK surface', () => {
  test('exports exactly the names the served module re-exports', () => {
    expect(Object.keys(ui).sort()).toEqual([...UI_EXPORTS].sort());
  });

  test('public presentation primitives share identical function references across ui, page, primitives, charts, and views', () => {
    expect(ui.Dropdown).toBe(Dropdown);
    expect(page.Tabs).toBe(Tabs);
    expect(page.PageHeader).toBe(views.PageHeader);
    for (const [name, fn] of Object.entries(ui)) {
      if (name in primitives) expect(fn).toBe((primitives as Record<string, unknown>)[name]);
      if (name in charts) expect(fn).toBe((charts as Record<string, unknown>)[name]);
      if (name in views) expect(fn).toBe((views as Record<string, unknown>)[name]);
      expect((page as Record<string, unknown>)[name]).toBe(fn);
    }
    const { container } = render(<ui.SplitView list={<p>Items</p>} detail={<p>Selected</p>} selected />);
    expect(container.querySelector('.split-list-detail')).not.toBeNull();
    void SplitListDetail;
  });

  test("the split's layout props the host sets for itself are not on the public type", () => {
    // @ts-expect-error `expandList` belongs to the shell's own rooms.
    const expand: Parameters<typeof ui.SplitView>[0] = { list: null, detail: null, expandList: true };
    expect('list' in expand && expand.list).toBeNull();
  });
});

describe('the kit', () => {
  const announce = vi.fn();
  const host = { column: () => undefined, app: true, announce } as unknown as UiHost;
  const withHost = (node: React.ReactNode) => render(<UiHostContext.Provider value={host}>{node}</UiHostContext.Provider>);

  test('a card inside a card is a plain group, never a box in a box', () => {
    const { container } = withHost(
      <Card title="Outer">
        <Card title="Inner">x</Card>
      </Card>,
    );
    expect(container.querySelectorAll('.kit-card')).toHaveLength(1);
    expect(container.querySelectorAll('.kit-group')).toHaveLength(1);
  });

  test('a stat inside a card is a figure in that box, and a stat on its own keeps its own', () => {
    const { container } = withHost(
      <>
        <Card title="Totals">
          <StatCard label="Things" value="17" />
        </Card>
        <StatCard label="Alone" value="1" />
      </>,
    );
    const stats = container.querySelectorAll('.kit-stat');
    expect(stats[0]).toHaveClass('kit-stat-plain');
    expect(stats[1]).not.toHaveClass('kit-stat-plain');
  });

  test("a value keeps every digit of an id past 2^53, and says a display rule's tone as the looks do", () => {
    withHost(
      <>
        <Value value="9007199254740993" />
        <Value value="review" display={{ tone: { review: 'warn' } }} />
      </>,
    );
    expect(screen.getByText('9007199254740993')).toBeInTheDocument();
    expect(screen.getByText('Review')).toHaveClass('tone', 'tone-warn');
  });

  test("a column that references a record says the record's name, as the lists do, and its key where the name is not the reader's", async () => {
    const column = {
      meta: { name: 'provider_id', type: 'integer', references: { table: 'provider', column: 'id' } },
      rule: null,
      label: 'Provider',
    };
    const refs = {
      column: () => column,
      app: true,
      scope: [],
      choiceName: async (_field: unknown, key: string | number) => (key === 2 ? { key, label: 'Dr. Leo Martinez' } : null),
    } as unknown as UiHost;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UiHostContext.Provider value={refs}>
          <Value value={2} resource="appointment" column="provider_id" />
          <Value value={3} resource="appointment" column="provider_id" />
        </UiHostContext.Provider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText('Dr. Leo Martinez')).toBeInTheDocument();
    expect(await screen.findByText('3')).toBeVisible();
    expect(screen.queryByText('2')).toBeNull();
  });

  test('a name the network dropped is asked again when the connection is back; one refused is not', async () => {
    const column = {
      meta: { name: 'provider_id', type: 'integer', references: { table: 'provider', column: 'id' } },
      rule: null,
      label: 'Provider',
    };
    const asked: unknown[] = [];
    let dropped = true;
    const refs = {
      column: () => column,
      app: true,
      scope: [],
      choiceName: async (_field: unknown, key: string | number) => {
        asked.push(key);
        if (key === 41) throw Object.assign(new Error('Not yours.'), { status: 403 });
        if (dropped) throw new TypeError('Failed to fetch');
        return { key, label: 'Dr. Ada Quist' };
      },
    } as unknown as UiHost;
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <UiHostContext.Provider value={refs}>
          <Value value={40} resource="appointment" column="provider_id" />
          <Value value={41} resource="appointment" column="provider_id" />
        </UiHostContext.Provider>
      </QueryClientProvider>,
    );
    // The key's place is held, unseen, until the read has settled.
    await waitFor(() => expect(screen.getByText('40')).toBeVisible());
    await waitFor(() => expect(screen.getByText('41')).toBeVisible());
    dropped = false;
    // What React Query asks again once the browser is online: the reads that failed.
    await act(() => client.refetchQueries({ predicate: (query) => query.state.status === 'error' }));
    expect(await screen.findByText('Dr. Ada Quist')).toBeInTheDocument();
    expect(asked).toEqual([40, 41, 40]);
  });

  describe('a table', () => {
    // The kit's other tests leave their markup up, and a table's text is the same words.
    beforeEach(cleanup);
    afterEach(cleanup);
    const rows = [
      { id: 7, name: 'Maple Court', status: 'review', rent: 1900 },
      { id: 9007199254740991, name: 'Birch Court', status: 'ready', rent: 2100 },
    ];
    const columns = [
      { key: 'name', label: 'Home' },
      { key: 'status', label: 'Status', display: { tone: { review: 'warn', ready: 'good' } } },
      { key: 'rent', label: 'Rent', align: 'right' as const },
    ];

    test("is the look's table: each cell a value, dressed as its column is, with a name for assistive technology", () => {
      withHost(<Table ariaLabel="Homes" columns={columns} rows={rows} />);
      const table = screen.getByRole('table', { name: 'Homes' });
      expect(table.closest('.table-wrap')).not.toBeNull();
      expect(screen.getAllByRole('columnheader').map((head) => head.textContent)).toEqual(['Home', 'Status', 'Rent']);
      expect(screen.getByText('Review')).toHaveClass('tone', 'tone-warn');
      expect(screen.getByRole('columnheader', { name: 'Rent' })).toHaveClass('align-right');
    });

    test('keeps every digit of an id past 2^53 a column draws', () => {
      withHost(<Table ariaLabel="Homes" columns={[{ key: 'id', label: 'Id' }]} rows={[{ id: '9007199254740993' }]} />);
      expect(screen.getByText('9007199254740993')).toBeInTheDocument();
    });

    test('sorts by the caller: a head is a button only with onSort, says which way it stands, and never reorders the rows', () => {
      const { rerender } = withHost(<Table ariaLabel="Homes" columns={columns} rows={rows} />);
      expect(screen.queryByRole('button')).toBeNull();
      const onSort = vi.fn();
      rerender(
        <UiHostContext.Provider value={host}>
          <Table ariaLabel="Homes" columns={columns} rows={rows} sort={{ key: 'rent', direction: 'desc' }} onSort={onSort} />
        </UiHostContext.Provider>,
      );
      expect(screen.getByRole('columnheader', { name: /Rent/ })).toHaveAttribute('aria-sort', 'descending');
      expect(screen.getByRole('columnheader', { name: 'Home' })).not.toHaveAttribute('aria-sort');
      fireEvent.click(screen.getByRole('button', { name: 'Home' }));
      expect(onSort).toHaveBeenCalledWith('name');
      expect(
        screen
          .getAllByRole('row')
          .slice(1)
          .map((row) => row.textContent?.slice(0, 5)),
      ).toEqual(['Maple', 'Birch']);
    });

    test('links a row by its first cell, once for a click on it and once for a click beside it', () => {
      const onRowClick = vi.fn();
      withHost(<Table ariaLabel="Homes" columns={columns} rows={rows} onRowClick={onRowClick} />);
      fireEvent.click(screen.getByRole('button', { name: 'Maple Court' }));
      expect(onRowClick).toHaveBeenCalledTimes(1);
      expect(onRowClick).toHaveBeenLastCalledWith(rows[0]);
      fireEvent.click(screen.getByText('Ready'));
      expect(onRowClick).toHaveBeenCalledTimes(2);
      expect(onRowClick).toHaveBeenLastCalledWith(rows[1]);
    });

    describe('identity cell', () => {
      const identity = [
        { key: 'name', label: 'Home', secondary: 'ref', copy: true },
        { key: 'status', label: 'Status' },
      ];
      const identityRows = [{ name: 'Maple Court', ref: 'EXT-0000000000000000000000000001', status: 'ready' }];

      test('draws a secondary line under the primary, and the weight is the primary line only', () => {
        withHost(<Table ariaLabel="Homes" columns={identity} rows={identityRows} />);
        const secondary = screen.getByText('EXT-0000000000000000000000000001');
        expect(secondary).toHaveClass('kit-cell-secondary');
        expect(secondary).not.toHaveClass('kit-cell-primary-strong');
        const cell = secondary.closest('td')!;
        expect(cell).toHaveClass('kit-cell');
        expect(within(cell).getByText('Maple Court').closest('.kit-cell-primary')).toHaveClass('kit-cell-primary-strong');
        // Only the first column is strong unless said; `emphasis` says it either way.
        expect(screen.getByText('ready').closest('.kit-cell-primary')).not.toHaveClass('kit-cell-primary-strong');
      });

      test('takes a function for the secondary and `emphasis` to turn the first column down', () => {
        withHost(
          <Table
            ariaLabel="Homes"
            columns={[{ key: 'name', label: 'Home', emphasis: 'normal', secondary: (row) => `#${String(row.name).length}` }]}
            rows={identityRows}
          />,
        );
        expect(screen.getByText('#11')).toHaveClass('kit-cell-secondary');
        expect(screen.getByText('Maple Court').closest('.kit-cell-primary')).not.toHaveClass('kit-cell-primary-strong');
      });

      test('holds both lines in the one link, with no interactive element nested in it, and the copy button beside it', async () => {
        const onRowClick = vi.fn();
        withHost(<Table ariaLabel="Homes" columns={identity} rows={identityRows} onRowClick={onRowClick} />);
        const link = screen.getByRole('button', { name: /Maple Court/ });
        expect(link).toHaveClass('kit-table-link');
        expect(link).toHaveTextContent('EXT-0000000000000000000000000001');
        expect(link.querySelector('a, button, [role="button"], [tabindex]')).toBeNull();
        const copy = screen.getByRole('button', { name: 'Copy Home' });
        expect(link.contains(copy)).toBe(false);
        expect(copy.closest('td')).toBe(link.closest('td'));
        announce.mockClear();
        fireEvent.click(copy);
        expect(onRowClick).not.toHaveBeenCalled();
        // The copy settles inside the test (said either way: happy-dom may refuse the clipboard), never after it.
        await waitFor(() => expect(announce).toHaveBeenCalledTimes(1));
      });

      test("puts the weight on `.kit-cell-primary-strong` alone, in the kit's sheet and not on a cell", () => {
        const css = readFileSync('packages/mistri/src/client/components/sdk/kit.css', 'utf8');
        expect(css).toMatch(/\.kit-cell-primary-strong\s*\{[^}]*font-weight:\s*500/);
        expect(css).toMatch(/\.kit-cell-secondary\s*\{[^}]*font-weight:\s*400[^}]*overflow-wrap:\s*anywhere/);
        const theme = readFileSync('packages/kit/src/client/themeFamilies.css', 'utf8');
        expect(theme).toMatch(/td:is\(:first-child:not\(\.row-host\), \.row-host \+ td\):not\(\.kit-cell\)\s*\{ font-weight: 500/);
        expect(theme).not.toMatch(/td\.num\s*\{[^}]*font-weight/);
      });
    });

    test('says its empty note under the head, and lets a column draw its own cell', () => {
      withHost(
        <Table
          ariaLabel="Homes"
          columns={[{ key: 'name', label: 'Home', render: (row) => <em>{String(row.name).toUpperCase()}</em> }]}
          rows={[] as Array<{ name: string }>}
          empty="No homes yet."
        />,
      );
      expect(screen.getByText('No homes yet.')).toBeInTheDocument();
      expect(screen.getAllByRole('row')).toHaveLength(1);
    });
  });

  test('a meter is a meter to assistive technology', () => {
    withHost(<Meter value={30} max={60} label="30 of 60" />);
    expect(screen.getByRole('meter', { name: '30 of 60' })).toHaveAttribute('aria-valuenow', '30');
  });

  test("a meter is named and read in the App's words: ariaLabel names it, valueLabel says its value", () => {
    withHost(<Meter value={12} max={40} label={<b>12</b>} ariaLabel="Seats taken" valueLabel="12 of 40 seats" />);
    const meter = screen.getByRole('meter', { name: 'Seats taken' });
    expect(meter).toHaveAttribute('aria-valuetext', '12 of 40 seats');
    expect(meter).toHaveAttribute('aria-valuenow', '12');
    expect(meter).not.toHaveClass('meter-fluid');
  });

  test('a fluid meter stretches across what it is given; ariaLabel says other words than a string label', () => {
    withHost(<Meter value={3} max={4} tone="warning" label="3/4" ariaLabel="Steps done" fluid />);
    const meter = screen.getByRole('meter', { name: 'Steps done' });
    expect(meter).toHaveClass('meter-wrap', 'meter-warn', 'meter-fluid');
    expect(meter).not.toHaveAttribute('aria-valuetext');
  });
});

describe('@mistriwork/mistri/ui/testing', () => {
  test('answers a declared read with its show, sort and limit, and a hook from the same rows', async () => {
    const declaration = {
      title: 'People',
      component: { id: 'people', props: { n: { default: 2 } } },
      rows: { list: { from: 'person', show: ['name'], sort: 'name desc', limit: 2 } },
    };
    const Seen = ({ rows, props }: { rows: { list: Array<{ name: string }> }; props: { n: number } }) => {
      const all = useRows('person', { show: ['name', 'age'] });
      return (
        <p>
          {rows.list.map((row) => Object.keys(row).join('+') + ':' + row.name).join(' ')} n={props.n} hook={all.data?.length ?? '…'}
        </p>
      );
    };
    const data = fixtures<{ person: { name: string; age: number } }>({
      person: [
        { name: 'Ann', age: 3 },
        { name: 'Cy', age: 5 },
        { name: 'Bo', age: 4 },
      ],
    });
    renderSection(Seen, declaration, { data });
    expect(await screen.findByText('name:Cy name:Bo n=2 hook=3')).toBeInTheDocument();
  });

  test("a useRows read carries the resource's key beside show, as a List's rows do", async () => {
    const Seen = () => {
      const rows = useRows('person', { show: ['name'] });
      return <p>{rows.data?.map((row) => Object.keys(row).join('+') + ':' + String(row.id)).join(' ') ?? '…'}</p>;
    };
    const data = fixtures<{ person: { id: number; name: string; age: number } }>({
      person: [{ id: 7, name: 'Ann', age: 3 }],
    });
    renderSection(Seen, { title: 'People', component: { id: 'people' } }, { data });
    expect(await screen.findByText('name+id:7')).toBeInTheDocument();
  });

  test("a useRecord read carries the record's key beside show, as its type says", async () => {
    const Seen = () => {
      const record = useRecord('person', { id: 7 }, ['name']);
      return <p>{record.data ? Object.keys(record.data).join('+') + ':' + String(record.data.id) : '…'}</p>;
    };
    const data = fixtures<{ person: { id: number; name: string; age: number } }>({
      person: [{ id: 7, name: 'Ann', age: 3 }],
    });
    renderSection(Seen, { title: 'People', component: { id: 'people' } }, { data });
    expect(await screen.findByText('name+id:7')).toBeInTheDocument();
  });

  test('answers a declared total with the fixtures measured whole: one figure, or a group for each value', async () => {
    const declaration = {
      component: { id: 'ages' },
      figures: {
        people: { from: 'person', measure: 'count' },
        years: { from: 'person', measure: 'sum age' },
        byTeam: { from: 'person', measure: 'sum age', by: 'team' },
        nobody: { from: 'absent', measure: 'count' },
        noAge: { from: 'absent', measure: 'max age' },
      },
    };
    const Seen = ({ figures }: { figures: Record<string, unknown> }) => <p>{JSON.stringify(figures)}</p>;
    const data = fixtures<{ person: { age: number; team: string } }>({
      person: [
        { age: 3, team: 'red' },
        { age: 5, team: 'blue' },
        { age: 4, team: 'red' },
      ],
    });
    renderSection(Seen, declaration, { data });
    expect(
      await screen.findByText(
        '{"people":3,"years":12,"byTeam":[{"key":"red","value":7},{"key":"blue","value":5}],"nobody":0,"noAge":null}',
      ),
    ).toBeInTheDocument();
  });

  test("useMessage says the App's catalog with its arguments, and a key it lacks as itself", () => {
    const Help = () => (
      <p>
        {useMessage('help.title')} · {useMessage('help.results', { count: 1 })} · {useMessage('help.results', { count: 3 })} ·{' '}
        {useMessage('help.missing')}
      </p>
    );
    renderSection(
      Help,
      { title: 'Help', component: { id: 'help' } },
      {
        messages: { 'help.title': 'Centro de ayuda', 'help.results': '{count, plural, one {# artículo} other {# artículos}}' },
      },
    );
    expect(screen.getByText('Centro de ayuda · 1 artículo · 3 artículos · help.missing')).toBeInTheDocument();
  });

  test('a message the server parsed is said as one written as text', () => {
    // The payload's form: each message parsed (intl-messageformat's own AST), as the server sends it.
    const parsed = {
      'help.hello': [
        { type: 0, value: 'Hola, ' },
        { type: 1, value: 'name' },
      ],
    };
    expect(sayAppMessage(parsed, 'help.hello', { name: 'Ana' })).toBe('Hola, Ana');
    expect(sayAppMessage(parsed, 'help.hello')).toBe('help.hello');
    expect(sayAppMessage(undefined, 'help.hello')).toBe('help.hello');
  });

  test('a story draws a section over the same fixtures, with no test runner', async () => {
    const Names = ({ rows }: { rows: { list: Array<{ name: string }> } }) => <p>{rows.list.map((row) => row.name).join(', ')}</p>;
    render(
      <FixtureSection
        component={Names}
        declaration={{ component: { id: 'names' }, rows: { list: { from: 'person', show: ['name'] } } }}
        options={{ data: fixtures({ person: [{ name: 'Ann' }, { name: 'Bo' }] }), width: 360 }}
      />,
    );
    expect(screen.getByText('Ann, Bo').closest('[data-component="names"]')).toBeInTheDocument();
  });

  test('draws a value renderer on one value, compact in a grid', () => {
    const Hours = ({ value, compact }: { value: unknown; compact: boolean }) => (
      <span>
        {String(value)}h{compact ? ' (compact)' : ''}
      </span>
    );
    renderValue(Hours, { id: 'hours' }, { value: 38, column: { name: 'hours', resource: 'timesheet' }, context: 'grid' });
    expect(screen.getByText('38h (compact)')).toBeInTheDocument();
  });
});

describe('a value renderer in the page', () => {
  test("draws the platform's value until its module arrives, and for good when it throws", async () => {
    vi.resetModules();
    const Throws = () => {
      throw new Error('renderer broke');
    };
    vi.doMock('./componentLoader.js', () => ({ loadComponent: () => Promise.resolve(Throws) }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ValueSlot } = await import('../../../../../kit/src/client/components/valueRenderers.js');
    /* The App shell's components (appnav.js), installed into the module graph just reset. */
    const { installShell } = await import('../../../../../kit/src/client/shellMode.js');
    installShell({ components: (await import('./appComponents.js')).appComponents });
    render(
      <table>
        <tbody>
          <tr>
            <td>
              <ValueSlot
                id="broken"
                value={1}
                column={{ name: 'n', resource: 't' }}
                context="grid"
                compact
                fallback={<span>plain 1</span>}
              />
            </td>
          </tr>
        </tbody>
      </table>,
    );
    expect(screen.getByText('plain 1')).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('the value renderer "broken" threw'), expect.anything()),
    );
    expect(screen.getByText('plain 1')).toBeInTheDocument();
    errors.mockRestore();
    vi.doUnmock('./componentLoader.js');
  });
});

describe('the Segmented, Stat and Columns blocks', () => {
  test('Segmented is one radio group whose arrows move the choice', () => {
    const onValueChange = vi.fn();
    render(
      <ui.SegmentedControl
        ariaLabel="Show"
        value="all"
        onValueChange={onValueChange}
        options={[
          { value: 'all', label: 'All' },
          { value: 'late', label: 'Late', count: 3 },
        ]}
      />,
    );
    expect(screen.getByRole('radiogroup', { name: 'Show' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /All/ })).toHaveAttribute('aria-checked', 'true');
    screen.getByRole('radio', { name: /All/ }).focus();
    fireEvent.keyDown(screen.getByRole('radio', { name: /All/ }), { key: 'ArrowRight' });
    expect(onValueChange).toHaveBeenCalledWith('late');
  });

  test('Stat says its value and delta, and Columns says every column in its table', () => {
    const { container } = render(
      <>
        <ui.StatCard label="Events" value="1,204" delta={{ value: '+12%', against: 'vs prior 30 d' }} trend={[1, 3, 2, 5]} />
        <ui.Columns
          series={[
            { key: 'a', label: 'Tracked' },
            { key: 'b', label: 'Business' },
          ]}
          rows={[
            { key: '2026-10-01', values: { a: 3, b: 1 } },
            { key: '2026-10-02', values: { a: 2, b: 0 } },
          ]}
        />
      </>,
    );
    expect(screen.getByText('1,204')).toBeInTheDocument();
    expect(screen.getByText('+12%')).toBeInTheDocument();
    expect(screen.getByText('vs prior 30 d')).toBeInTheDocument();
    expect(screen.getAllByText('Tracked').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('.chart-data tbody tr')).toHaveLength(2);
  });
});

/* A free-form page's sticky row of verbs at a phone's foot was covered by the notice its own action raised: the row
   now says what it is, and the stylesheet stands a notice above it as above a record's bar (style.css). */
test("a row at the page's foot says so, and an ordinary row says nothing", () => {
  const { container } = render(
    <>
      <ui.Row foot>
        <button type="button">Submit</button>
      </ui.Row>
      <ui.Row>
        <button type="button">Other</button>
      </ui.Row>
    </>,
  );
  const [foot, plain] = container.querySelectorAll('.kit-row');
  expect(foot).toHaveAttribute('data-foot-actions', '');
  expect(plain).not.toHaveAttribute('data-foot-actions');
});

/* A cluster is a grid whose columns are as wide as `min` where there is room and fewer where there is not: the width
   it asks of a column is the box's own at most, so a phone gets one and nothing scrolls sideways (kit.css). */
test('a cluster asks each column for its minimum width, 16rem unless told, and takes a gap of the Stack and Row scale', () => {
  const { container } = render(
    <>
      <ui.Cluster>
        <span>One</span>
        <span>Two</span>
      </ui.Cluster>
      <ui.Cluster min="9rem" gap="tight" className="mine">
        <span>Three</span>
      </ui.Cluster>
    </>,
  );
  const [plain, narrow] = container.querySelectorAll<HTMLElement>('.kit-cluster');
  expect(plain.style.getPropertyValue('--kit-cluster-min')).toBe('16rem');
  expect(plain).toHaveClass('kit-gap-field');
  expect(narrow.style.getPropertyValue('--kit-cluster-min')).toBe('9rem');
  expect(narrow).toHaveClass('kit-gap-tight', 'mine');
  expect(plain.textContent).toBe('OneTwo');
});

describe('a Card with a count or an action, Items, Beside and the nav ground', () => {
  afterEach(cleanup);

  test('a Card is a header row only when it has a count or an action; 0 is a count', () => {
    const { container, rerender } = render(<ui.Card title="Plain">x</ui.Card>);
    expect(container.querySelector('.kit-card-head')).toBeNull();
    expect(container.querySelector('h3.kit-card-title')?.textContent).toBe('Plain');
    rerender(
      <ui.Card title="Leads" count={0} action={<button type="button">Add</button>}>
        x
      </ui.Card>,
    );
    const head = container.querySelector('.kit-card-head')!;
    expect(head.querySelector('h3')?.textContent).toBe('Leads');
    expect(head.querySelector('.kit-card-count')?.textContent).toBe('0');
    expect(head.querySelector('.kit-card-action button')?.textContent).toBe('Add');
    // A nested card (a plain group) gets the same header.
    rerender(
      <ui.Card title="Outer">
        <ui.Card title="Inner" count={3}>
          y
        </ui.Card>
      </ui.Card>,
    );
    expect(container.querySelector('.kit-group > .kit-card-head .kit-card-count')?.textContent).toBe('3');
    expect(container.querySelectorAll('.kit-card > .kit-card-head')).toHaveLength(0);
  });

  test('ground="nav" marks the box as the nav ground', () => {
    const { container } = render(<ui.Card ground="nav" title="Dark" />);
    expect(container.querySelector('.kit-card')).toHaveAttribute('data-ground', 'nav');
    cleanup();
    expect(render(<ui.Card title="Light" />).container.querySelector('[data-ground]')).toBeNull();
  });

  test('Items is a named list of rows with no head, and says `empty` when it has none', () => {
    const { container, rerender } = render(
      <ui.ItemList ariaLabel="Open work" empty={<span>Nothing open</span>}>
        <ui.ItemRow leading={<i>!</i>} title="Call Ana" description="Due today" actions={<button type="button">Done</button>} />
        {null}
        <ui.ItemRow title="Send quote" />
      </ui.ItemList>,
    );
    expect(screen.getByRole('list', { name: 'Open work' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(container.querySelector('thead')).toBeNull();
    expect(container.querySelector('.kit-item-note')?.textContent).toBe('Due today');
    expect(container.querySelector('.kit-item-lead')?.textContent).toBe('!');
    rerender(
      <ui.ItemList ariaLabel="Open work" empty={<span>Nothing open</span>}>
        {false}
      </ui.ItemList>,
    );
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('Nothing open')).toBeInTheDocument();
  });

  test('Items in groups are a list of lists, each under a head its own rows are named by', () => {
    const { container } = render(
      <ui.ItemList
        ariaLabel="Work"
        empty={<span>Nothing open</span>}
        groups={[
          { title: 'Overdue', count: 2, items: [<ui.ItemRow key="a" title="Call Ana" />, <ui.ItemRow key="b" title="Send quote" />] },
          { title: 'Nothing here', items: [] },
          { key: 'today', title: 'Today', items: <ui.ItemRow title="Ring Sam" leading={<i>9:00</i>} /> },
        ]}
      />,
    );
    expect(screen.getByRole('list', { name: 'Work' })).toBeInTheDocument();
    /* A run is named by its head; a run with no rows draws no head to stand over nothing. */
    const overdue = screen.getByRole('list', { name: /Overdue/ });
    expect(within(overdue).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByRole('list', { name: 'Today' })).toBeInTheDocument();
    expect(screen.queryByText('Nothing here')).toBeNull();
    expect(container.querySelectorAll('.kit-items-head')).toHaveLength(2);
    expect(container.querySelector('.kit-items-head-count')?.textContent).toBe('2');
    /* The head is sticky inside its run (the run is its containing block, so the next head takes its place), on the
       surface so rows do not show through, and a hairline under it: all said in the sheet that draws them. */
    expect(container.querySelector('.kit-items-head')?.parentElement).toHaveClass('kit-items-run');
    const css = readFileSync('packages/mistri/src/client/components/sdk/kit.css', 'utf8');
    const head = /\.kit-items-head \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(head).toMatch(/position: sticky/);
    expect(head).toMatch(/background: var\(--surface\)/);
    expect(head).toMatch(/border-bottom: 1px solid var\(--line\)/);
  });

  test('Items whose groups all have no rows says `empty`', () => {
    render(<ui.ItemList ariaLabel="Work" empty={<span>Nothing open</span>} groups={[{ title: 'Overdue', items: null }]} />);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('Nothing open')).toBeInTheDocument();
  });

  test('Items in a Card sit flush, as a Stat does', () => {
    const { container } = render(
      <>
        <ui.Card title="In">
          <ui.ItemList ariaLabel="a">
            <ui.ItemRow title="One" />
          </ui.ItemList>
        </ui.Card>
        <ui.ItemList ariaLabel="b">
          <ui.ItemRow title="Two" />
        </ui.ItemList>
      </>,
    );
    const [inside, alone] = container.querySelectorAll('.kit-items');
    expect(inside).toHaveClass('kit-items-flush');
    expect(alone).not.toHaveClass('kit-items-flush');
  });

  test('an Item with onClick has one keyboard target, the whole row answers a pointer, and its action does not', () => {
    const open = vi.fn();
    const act = vi.fn();
    const { container } = render(
      <ui.ItemList ariaLabel="Rows">
        <ui.ItemRow title="Ana Ruiz" description="note" onClick={open} actions={<button onClick={act}>Archive</button>} />
      </ui.ItemList>,
    );
    // The title is the one target; the action's button is its own.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Ana Ruiz', 'Archive']);
    fireEvent.click(screen.getByRole('button', { name: 'Ana Ruiz' }));
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.click(container.querySelector('.kit-item-note')!);
    expect(open).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    expect(act).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.kit-item')).toHaveClass('kit-item-clickable');
  });

  test('an Item with href is one link, and a plain Item is no target at all', () => {
    render(
      <ui.ItemList ariaLabel="Rows">
        <ui.ItemRow title="Lead 4" href="/leads/4" />
        <ui.ItemRow title="Plain" />
      </ui.ItemList>,
    );
    expect(screen.getByRole('link', { name: 'Lead 4' })).toHaveAttribute('href', '/leads/4');
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('Plain').closest('li')).not.toHaveClass('kit-item-clickable');
  });

  test("an Item's in-App href is followed in place; a modified click, another origin and no host keep the browser's", () => {
    const follow = vi.fn();
    const host = { follow } as unknown as UiHost;
    render(
      <UiHostContext.Provider value={host}>
        <ui.ItemList ariaLabel="Rows">
          <ui.ItemRow title="Lead 4" description="note" href="/leads/4" />
          <ui.ItemRow title="Docs" href="https://example.com/docs" />
        </ui.ItemList>
      </UiHostContext.Provider>,
    );
    const lead = screen.getByRole('link', { name: 'Lead 4' });
    expect(fireEvent.click(lead)).toBe(false);
    expect(follow).toHaveBeenCalledWith('/leads/4');
    // The row's pointer click is the link's own.
    fireEvent.click(screen.getByText('note'));
    expect(follow).toHaveBeenCalledTimes(2);
    expect(fireEvent.click(lead, { metaKey: true })).toBe(true);
    expect(fireEvent.click(screen.getByRole('link', { name: 'Docs' }))).toBe(true);
    expect(follow).toHaveBeenCalledTimes(2);
    cleanup();
    render(<ui.ItemRow title="Bare" href="/leads/5" />);
    expect(fireEvent.click(screen.getByRole('link', { name: 'Bare' }))).toBe(true);
  });

  test('Beside puts the main first and the rail at the asked width and edge', () => {
    const { container } = render(
      <>
        <ui.Beside rail={<span>Rail</span>}>
          <span>Main</span>
        </ui.Beside>
        <ui.Beside rail={<span>Left</span>} railWidth="14rem" side="start" className="mine">
          <span>Body</span>
        </ui.Beside>
      </>,
    );
    const [end, start] = container.querySelectorAll<HTMLElement>('.kit-beside');
    expect(end.style.getPropertyValue('--kit-beside-rail')).toBe('20rem');
    expect(end).not.toHaveClass('kit-beside-start');
    expect([...end.children].map((c) => c.textContent)).toEqual(['Main', 'Rail']);
    expect(start.style.getPropertyValue('--kit-beside-rail')).toBe('14rem');
    expect(start).toHaveClass('kit-beside-start', 'mine');
    expect([...start.children].map((c) => c.textContent)).toEqual(['Body', 'Left']);
  });

  test('Beside stacks under the width it is told, and takes only a plain length', () => {
    const { container } = render(
      <>
        <ui.Beside rail={<span>Rail</span>} stackBelow="60rem">
          <span>Main</span>
        </ui.Beside>
        <ui.Beside rail={<span>Rail</span>} stackBelow="1px) { } body { display: none">
          <span>Main</span>
        </ui.Beside>
      </>,
    );
    const rules = [...container.querySelectorAll('style')].map((style) => style.textContent ?? '');
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatch(/@container kit-beside \(max-width: 60rem\)/);
    expect(container.querySelector('.kit-beside')?.className).toMatch(/kit-beside-\w+/);
  });
});

describe('the words and levels a page under the platform head needs', () => {
  afterEach(cleanup);

  test("a Card's title is an h3 unless `level` says an h2 or an h4 (WCAG 1.3.1: an h3 under the page's h1 skips a level)", () => {
    const { container, rerender } = render(<ui.Card title="Plain">x</ui.Card>);
    expect(container.querySelector('h3.kit-card-title')?.textContent).toBe('Plain');
    rerender(
      <ui.Card title="Section" level={2}>
        x
      </ui.Card>,
    );
    expect(container.querySelector('h2.kit-card-title')?.textContent).toBe('Section');
    expect(container.querySelector('h3')).toBeNull();
    // In a header row (a count or an action) the heading keeps its level too.
    rerender(
      <ui.Card title="Section" level={4} count={2}>
        x
      </ui.Card>,
    );
    expect(container.querySelector('.kit-card-head > h4.kit-card-title')?.textContent).toBe('Section');
  });

  test('Text and VisuallyHidden are in the ui entry the guide names them in', () => {
    const { container } = render(
      <ui.Text muted size="sm">
        A note<ui.VisuallyHidden>, for the screen reader</ui.VisuallyHidden>
      </ui.Text>,
    );
    expect(container.querySelector('p.kit-text.kit-text-muted.kit-text-sm')).not.toBeNull();
    expect(container.querySelector('.kit-visually-hidden')?.textContent).toBe(', for the screen reader');
    expect(UI_EXPORTS).toContain('Text');
    expect(UI_EXPORTS).toContain('VisuallyHidden');
  });
});

describe('a Table whose box scrolls sideways', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    // Own properties set below shadow the prototype's; removing them restores the layout-less default.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const name of ['scrollWidth', 'clientWidth']) delete (HTMLElement.prototype as any)[name];
  });
  // A column that draws its own cell needs no host: this is about the box, not the values.
  const columns = [{ key: 'name', label: 'Name', render: (row: { name: string }) => row.name }];
  const rows = [{ name: 'Ada' }];
  /* happy-dom has no layout: say how wide the box and what it holds are. */
  const measured = (scroll: number, client: number) => {
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => scroll });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => client });
  };

  test('is a focusable, named region while it scrolls (WCAG 2.1.1), and a plain box while it fits', async () => {
    measured(480, 300);
    const { container, unmount } = render(<ui.Table ariaLabel="Open visits" columns={columns} rows={rows} />);
    const box = await vi.waitFor(() => {
      const found = container.querySelector('.kit-table')!;
      expect(found).toHaveAttribute('tabindex', '0');
      return found;
    });
    expect(box).toHaveAttribute('role', 'region');
    expect(screen.getByRole('region', { name: 'Open visits' })).toBe(box);
    unmount();
    measured(300, 300);
    const fits = render(<ui.Table ariaLabel="Open visits" columns={columns} rows={rows} />);
    await Promise.resolve();
    expect(fits.container.querySelector('.kit-table')).not.toHaveAttribute('tabindex');
    expect(screen.queryByRole('region')).toBeNull();
  });

  test('folds its last columns under the first cell before it scrolls, each value named for a screen reader', async () => {
    // Each column the box holds asks 150px of a 320px room: four ask 600, two fit.
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get(this: HTMLElement) {
        return this.querySelectorAll('th').length * 150;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 320 });
    type Deal = { name: string; owner: string; stage: string; amount: string };
    const four = (['name', 'owner', 'stage', 'amount'] as const).map((key) => ({
      key,
      label: key[0]!.toUpperCase() + key.slice(1),
      render: (row: Deal) => row[key],
    }));
    const { container } = render(
      <ui.Table ariaLabel="Deals" columns={four} rows={[{ name: 'Acme renewal', owner: 'Ada', stage: 'Won', amount: '$900' }]} />,
    );
    await vi.waitFor(() => expect(container.querySelectorAll('th')).toHaveLength(2));
    expect([...container.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Name', 'Owner']);
    const line = container.querySelector('td .kit-cell-folded')!;
    expect(line.textContent).toBe('Stage: WonAmount: $900');
    expect([...line.querySelectorAll('.visually-hidden')].map((label) => label.textContent)).toEqual(['Stage: ', 'Amount: ']);
    // Folding was enough: the box is not a scrolling region.
    expect(container.querySelector('.kit-table')).not.toHaveAttribute('tabindex');
  });
});

describe('a custom component section in a card', () => {
  // happy-dom lays nothing out, so the rule is read where it is written: a section is never a scroll container.
  test('clips sideways instead of scrolling (overflow-x: auto computes the other axis to auto, a second scroll in the card)', () => {
    const css = readFileSync('packages/mistri/src/client/components/sdk/kit.css', 'utf8');
    const rule = css.match(/\.custom-section,\s*\.custom-list\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(rule).toContain('overflow-x: clip');
    expect(rule).not.toMatch(/overflow(-x)?:\s*(auto|scroll)/);
  });
});
