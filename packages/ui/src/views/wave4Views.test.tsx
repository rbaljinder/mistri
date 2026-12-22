import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DataTable, type DataTableColumn } from './DataTable.js';
import { KanbanBoard } from './KanbanBoard.js';
import { GanttView } from './GanttView.js';
import { CsvImportWizard } from './CsvImportWizard.js';

afterEach(() => {
  cleanup();
});

describe('Wave 4 @mistriwork/ui extended views', () => {
  it('groups visible fields by ID and keeps the footer outside sorting', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    try {
      const data = [
        { id: 'Beta', input: 0, rate: null },
        { id: 'Alpha', input: 8, rate: 2 },
      ];
      const columns = [
        { id: 'input', header: 'Input' },
        { id: 'id', header: 'Agent', sortable: true },
        { id: 'rate', header: 'Rate' },
      ];
      const props = {
        columns,
        data,
        summary: { id: 'Total', input: 8 },
        cardLayout: { primary: 'id', columns: 2 as const, order: ['hidden', 'rate', 'rate'] },
      };
      const { container, rerender } = render(<DataTable {...props} />);
      const table = container.querySelector('table')!;
      const row = table.querySelector('tbody tr')!;
      const cells = row.querySelectorAll('td');
      expect(row.querySelector('[data-primary]')?.textContent).toBe('Beta');
      expect(cells[0].textContent).toBe('0');
      expect(cells[2].textContent).toBe('—');
      expect(cells[2].style.gridColumn).toBe('2');
      expect(cells[0].style.gridColumn).toBe('3');
      rerender(<DataTable {...props} mobileLayout="scroll" />);
      fireEvent.click(table.querySelector('.nx-table-sort-btn')!);
      expect(table.querySelector('tbody tr td:nth-child(2)')?.textContent).toBe('Alpha');
      expect(table.querySelector('tfoot:last-child td:nth-child(2)')?.textContent).toBe('Total');
      expect(table.querySelector('tfoot td')?.textContent).toBe('8');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('extends selection in displayed group order, excluding folded rows', () => {
    const data = ['one', 'two', 'three', 'four'].map((id, i) => ({ id, group: i % 2 ? 'Y' : 'X' }));
    const { container } = render(<DataTable data={data} columns={[{ id: 'id', header: 'Name' }]} selectable groupBy="group" />);
    const boxes = () => [...container.querySelectorAll<HTMLElement>('tbody [role=checkbox]')];
    const checked = () => boxes().map((el) => el.getAttribute('aria-checked') === 'true');
    fireEvent.click(boxes()[0]);
    fireEvent.click(boxes()[2], { shiftKey: true });
    expect(checked()).toEqual([true, true, true, false]);
    fireEvent.keyDown(boxes()[1], { key: ' ', shiftKey: true });
    expect(checked()).toEqual([false, false, true, false]);
    fireEvent.click(container.querySelector('.nx-table-group-btn')!);
    fireEvent.click(boxes()[1], { shiftKey: true });
    expect(checked()).toEqual([true, true]);
    fireEvent.click(container.querySelector('.nx-table-group-btn')!);
    expect(checked()).toEqual([false, false, true, true]);
  });

  it('keeps translated sorting and selection available on cards while scrolling tables retain their header', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    try {
      const props = {
        data: [
          { id: 'a', title: 'Alpha' },
          { id: 'b', title: 'Beta' },
        ],
        columns: [{ id: 'title', header: 'Nom', sortable: true }],
        words: { sortBy: 'Trier', sortDescending: 'Décroissant', selectAllVisible: 'Tout sélectionner' },
        selectable: true,
        defaultSort: { columnId: 'title', direction: 'desc' as const },
      };
      const { container, rerender } = render(<DataTable {...props} />);
      expect(screen.getByRole('button', { name: /Décroissant.*Nom/ })).toBeTruthy();
      expect(container.querySelector('.nx-table-cell[data-primary]')?.textContent).toBe('Beta');
      fireEvent.click(screen.getByRole('checkbox', { name: 'Tout sélectionner' }));
      rerender(<DataTable {...props} mobileLayout="scroll" />);
      expect(container.querySelector('.nx-table-sort')).toBeNull();
      expect(container.querySelector('th[aria-sort="descending"]')).toBeTruthy();
      expect(screen.getByRole('checkbox', { name: 'Tout sélectionner' }).getAttribute('aria-checked')).toBe('true');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('DataTable supports density, pinned columns, and expandable rows', () => {
    interface RowItem {
      id: string;
      code: string;
      name: string;
      detail: string;
    }
    const data: RowItem[] = [
      { id: '1', code: 'A-1', name: 'Valve', detail: 'Needs inspection' },
      { id: '2', code: 'A-2', name: 'Pump', detail: 'Nominal' },
    ];
    const columns: DataTableColumn<RowItem>[] = [
      { id: 'code', header: 'Code', pinned: 'left' },
      { id: 'name', header: 'Name' },
    ];

    const { container } = render(
      <DataTable
        ariaLabel="Assets"
        data={data}
        columns={columns}
        getRowId={(r) => r.id}
        density="compact"
        renderExpandedRow={(r) => <div data-testid={`detail-${r.id}`}>{r.detail}</div>}
      />,
    );

    expect(container.querySelector('[data-density="compact"]')).toBeTruthy();
    expect(container.querySelector('[data-pinned="left"]')).toBeTruthy();

    const expandButtons = screen.getAllByRole('button', { name: /expand/i });
    fireEvent.click(expandButtons[0]!);
    expect(screen.getByTestId('detail-1')).toHaveTextContent('Needs inspection');
  });

  it('KanbanBoard supports collapsible lanes and localized words', () => {
    const { container } = render(
      <KanbanBoard
        ariaLabel="Tablero"
        columns={[
          { id: 'todo', title: 'Pendiente' },
          { id: 'done', title: 'Hecho' },
        ]}
        cards={[
          { id: 'c1', title: 'Revisar esquema' },
          { id: 'c2', title: 'Publicar v1.8' },
        ]}
        defaultValue={{ todo: ['c1'], done: ['c2'] }}
        defaultCollapsedLanes={['done']}
        words={{
          collapseLane: 'Contraer columna',
          expandLane: 'Expandir columna',
          empty: 'Sin tarjetas',
        }}
      />,
    );

    expect(container.querySelector('[data-collapsed]')).toBeTruthy();
    const expandDone = screen.getByRole('button', { name: /Expandir columna/i });
    fireEvent.click(expandDone);
    expect(screen.getByText('Publicar v1.8')).toBeInTheDocument();
  });

  it('GanttView renders dependsOn SVG dependency arrows and respects localized words', () => {
    const { container } = render(
      <GanttView
        ariaLabel="Cronograma"
        min={0}
        max={12}
        tasks={[
          { id: 't1', name: 'Diseño', start: 0, end: 4, progress: 100 },
          { id: 't2', name: 'Implementación', start: 4, end: 9, progress: 40, dependsOn: ['t1'] },
        ]}
        words={{ taskColumn: 'Tarea' }}
      />,
    );

    expect(screen.getByText('Tarea')).toBeInTheDocument();
    const depSvg = container.querySelector('svg.nx-gantt-deps');
    expect(depSvg).toBeTruthy();
    expect(depSvg?.querySelectorAll('path.nx-gantt-dep-line').length).toBe(1);
  });

  it('CsvImportWizard validates boolean, enum, money, and url fields with localized words', () => {
    const csv = ['paid,tier,amount,link', 'yes,pro,$125.50,https://example.com/inv/1', 'maybe,gold,not-money,javascript:bad'].join('\n');

    render(
      <CsvImportWizard
        initialCsv={csv}
        schemaFields={[
          { key: 'paid', label: 'Pagada', type: 'boolean', required: true },
          { key: 'tier', label: 'Nivel', type: 'enum', options: ['free', 'pro'], required: true },
          { key: 'amount', label: 'Monto', type: 'money', required: true },
          { key: 'link', label: 'Enlace', type: 'url', required: true },
        ]}
        words={{
          stepSourceTitle: 'Subir',
          stepMappingTitle: 'Mapear',
          stepDryRunTitle: 'Validar',
        }}
      />,
    );

    expect(screen.getByText('Subir')).toBeInTheDocument();
    expect(screen.getByText('Mapear')).toBeInTheDocument();
    expect(screen.getByText('Validar')).toBeInTheDocument();

    // Advance to mapping and then dry-run validation
    fireEvent.click(screen.getByRole('button', { name: /Map columns/i }));
    fireEvent.click(screen.getByRole('button', { name: /Validate/i }));
    // Second row has invalid boolean/enum/money/url while first row is valid
    expect(screen.getByText(/Expected boolean/i)).toBeInTheDocument();
    expect(screen.getByText(/Invalid value "gold"/i)).toBeInTheDocument();
    expect(screen.getByText(/Expected monetary amount/i)).toBeInTheDocument();
    expect(screen.getByText(/Invalid URL "javascript:bad"/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Commit import \(1 row\)/i })).toBeInTheDocument();
  });

  it('CsvImportWizard lazily loads .xlsx workbooks, supports multi-sheet switching, and commits parsed rows', async () => {
    const { Buffer } = await import('node:buffer');
    const { deflateRawSync } = await import('node:zlib');
    const crcTable = (() => {
      const t = new Int32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c;
      }
      return t;
    })();
    const crc = (buf: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 255]! ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const zip = (entries: Array<{ name: string; xml: string }>) => {
      const locals: Buffer[] = [];
      const centrals: Buffer[] = [];
      let offset = 0;
      for (const entry of entries) {
        const name = Buffer.from(entry.name, 'utf8');
        const raw = Buffer.from(entry.xml, 'utf8');
        const comp = deflateRawSync(raw);
        const sum = crc(raw);
        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034b50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(8, 8);
        lh.writeUInt32LE(sum, 14);
        lh.writeUInt32LE(comp.length, 18);
        lh.writeUInt32LE(raw.length, 22);
        lh.writeUInt16LE(name.length, 26);
        locals.push(lh, name, comp);
        const ch = Buffer.alloc(46);
        ch.writeUInt32LE(0x02014b50, 0);
        ch.writeUInt16LE(20, 4);
        ch.writeUInt16LE(20, 6);
        ch.writeUInt16LE(0x0800, 8);
        ch.writeUInt16LE(8, 10);
        ch.writeUInt32LE(sum, 16);
        ch.writeUInt32LE(comp.length, 20);
        ch.writeUInt32LE(raw.length, 24);
        ch.writeUInt16LE(name.length, 28);
        ch.writeUInt32LE(offset, 42);
        centrals.push(ch, name);
        offset += lh.length + name.length + comp.length;
      }
      const cd = Buffer.concat(centrals);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(entries.length, 8);
      eocd.writeUInt16LE(entries.length, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, cd, eocd]);
    };

    const xlsxBytes = zip([
      {
        name: '_rels/.rels',
        xml: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
      },
      {
        name: 'xl/workbook.xml',
        xml: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Cover" sheetId="1" r:id="rId1"/><sheet name="Accounts" sheetId="2" r:id="rId2"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        xml: '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        xml: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Notes</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Read me</t></is></c></row></sheetData></worksheet>',
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        xml: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>amount</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Acme Corp</t></is></c><c r="B2"><v>450</v></c></row></sheetData></worksheet>',
      },
    ]);

    const committed: unknown[] = [];
    const { container } = render(
      <CsvImportWizard
        schemaFields={[
          { key: 'name', label: 'Name', required: true },
          { key: 'amount', label: 'Amount', type: 'number', required: true },
        ]}
        onCommitImport={(res) => committed.push(res)}
      />,
    );

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toContain('.xlsx');

    const file = new File([xlsxBytes], 'accounts.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    fireEvent.change(input, { target: { files: [file] } });

    const sheetSelect = await screen.findByRole('button', { name: /Select worksheet/i });
    fireEvent.click(sheetSelect);
    fireEvent.click(await screen.findByRole('option', { name: /Accounts/i }));

    fireEvent.click(screen.getByRole('button', { name: /Map columns/i }));
    fireEvent.click(screen.getByRole('button', { name: /Run dry-run validation/i }));
    fireEvent.click(screen.getByRole('button', { name: /Commit import \(1 row\)/i }));

    expect(committed).toHaveLength(1);
    expect((committed[0] as { records: Array<Record<string, unknown>> }).records).toEqual([{ name: 'Acme Corp', amount: 450 }]);
  });

  it('CsvImportWizard keeps what was given last, however long an earlier file takes to read', async () => {
    const { container } = render(<CsvImportWizard schemaFields={[{ key: 'name', label: 'Name', required: true }]} />);
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const slow = new File(['PK\u0003\u0004 not a workbook'], 'slow.xlsx');
    let read!: (bytes: ArrayBuffer) => void;
    slow.arrayBuffer = () => new Promise((done) => (read = done));
    fireEvent.change(input, { target: { files: [slow] } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'name\nAcme' } });
    await act(async () => read(new ArrayBuffer(8)));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(screen.getByRole('textbox')).toHaveValue('name\nAcme');
    expect(screen.queryByText(/slow\.xlsx/)).toBeNull();

    const late = new File(['name\nLate'], 'late.csv', { type: 'text/csv' });
    let head!: (bytes: ArrayBuffer) => void;
    const first = new Promise<ArrayBuffer>((done) => (head = done));
    late.slice = () => Object.assign(new Blob(['name']), { arrayBuffer: () => first });
    fireEvent.change(input, { target: { files: [late] } });
    fireEvent.change(input, { target: { files: [new File(['name\nLast'], 'last.csv', { type: 'text/csv' })] } });
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('name\nLast'));
    head(new ArrayBuffer(4));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect(screen.getByRole('textbox')).toHaveValue('name\nLast');
  });
});
