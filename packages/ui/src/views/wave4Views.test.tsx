import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DataTable, type DataTableColumn } from './DataTable.js';
import { KanbanBoard } from './KanbanBoard.js';
import { GanttView } from './GanttView.js';
import { CsvImportWizard } from './CsvImportWizard.js';

afterEach(() => {
  cleanup();
});

describe('Wave 4 @mistriwork/ui extended views', () => {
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
});
