/**
 * `<ArtifactViewer>`: structured side-panel previewer for AI-generated artifacts
 * (sandboxed HTML, isolated SVG, Markdown, CSV/structured tables, SVG charts, and code)
 * with version switching, preview/source toggle, copy, and download.
 */
import { useMemo, useState } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { BarChart, LineChart } from '@mistriwork/ui/charts.js';

export type AgentArtifactKind = 'html' | 'svg' | 'markdown' | 'table' | 'chart' | 'code';

export interface AgentArtifactTableData {
  readonly columns: readonly string[];
  readonly rows: ReadonlyArray<ReadonlyArray<string | number>>;
}

export interface AgentArtifactChartData {
  readonly chartType?: 'bar' | 'line';
  readonly xKey: string;
  readonly series: ReadonlyArray<{ readonly key: string; readonly label: string; readonly color?: string }>;
  readonly data: ReadonlyArray<Record<string, string | number>>;
}

export interface AgentArtifactVersion {
  readonly id: string;
  readonly label?: string;
  readonly content: string;
  readonly createdAt?: string;
  readonly table?: AgentArtifactTableData;
  readonly chart?: AgentArtifactChartData;
}

export interface AgentArtifact {
  readonly id: string;
  readonly title: string;
  readonly kind: AgentArtifactKind;
  readonly content: string;
  readonly language?: string;
  readonly filename?: string;
  readonly versions?: readonly AgentArtifactVersion[];
  readonly table?: AgentArtifactTableData;
  readonly chart?: AgentArtifactChartData;
}

export interface ArtifactViewerProps {
  readonly artifact: AgentArtifact;
  readonly activeVersionId?: string;
  readonly onVersionChange?: (versionId: string) => void;
  readonly onClose?: () => void;
  readonly className?: string;
}

function parseCsvTable(raw: string): AgentArtifactTableData | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const delim = lines[0]!.includes('\t') ? '\t' : ',';
  const splitLine = (line: string): string[] => {
    if (delim === '\t') return line.split('\t').map((c) => c.trim());
    const cells: string[] = [];
    let current = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          quoted = !quoted;
        }
      } else if (ch === ',' && !quoted) {
        cells.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cells.push(current.trim());
    return cells;
  };
  const columns = splitLine(lines[0]!);
  const rows = lines.slice(1).map(splitLine);
  return { columns, rows };
}

function defaultFilename(artifact: AgentArtifact): string {
  if (artifact.filename) return artifact.filename;
  const base =
    artifact.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'artifact';
  const ext: Record<AgentArtifactKind, string> = {
    html: 'html',
    svg: 'svg',
    markdown: 'md',
    table: 'csv',
    chart: 'json',
    code: artifact.language || 'txt',
  };
  return `${base}.${ext[artifact.kind]}`;
}

function mimeTypeFor(kind: AgentArtifactKind): string {
  switch (kind) {
    case 'html':
      return 'text/html;charset=utf-8';
    case 'svg':
      return 'image/svg+xml;charset=utf-8';
    case 'markdown':
      return 'text/markdown;charset=utf-8';
    case 'table':
      return 'text/csv;charset=utf-8';
    case 'chart':
      return 'application/json;charset=utf-8';
    default:
      return 'text/plain;charset=utf-8';
  }
}

function renderMarkdownBlocks(content: string) {
  const blocks = content.split(/\n{2,}/).filter((block) => block.trim().length > 0);
  return blocks.map((block, idx) => {
    const trimmed = block.trim();
    const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (heading) {
      return (
        <h4 key={idx} className="kit-agent-msg-h">
          {heading[2]}
        </h4>
      );
    }
    if (trimmed.startsWith('```')) {
      const code = trimmed.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
      return (
        <pre key={idx} className="kit-agent-code">
          <code>{code}</code>
        </pre>
      );
    }
    const lines = trimmed.split('\n');
    if (lines.every((line) => /^\s*[-*+]\s+/.test(line))) {
      return (
        <ul key={idx} className="kit-agent-msg-list">
          {lines.map((line, li) => (
            <li key={li}>{line.replace(/^\s*[-*+]\s+/, '')}</li>
          ))}
        </ul>
      );
    }
    return (
      <p key={idx} className="kit-agent-msg-para">
        {trimmed}
      </p>
    );
  });
}

export function ArtifactViewer({ artifact, activeVersionId, onVersionChange, onClose, className }: ArtifactViewerProps) {
  const versions = artifact.versions ?? [];
  /* The version picked, and of which artifact: until one is, the newest is shown, as it arrives. */
  const [picked, setPicked] = useState<{ artifact: string; version: string }>();
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const [copied, setCopied] = useState(false);

  const selectedVersionId = activeVersionId ?? (picked?.artifact === artifact.id ? picked.version : undefined);
  const activeVersion = versions.find((v) => v.id === selectedVersionId) ?? versions[versions.length - 1];
  const content = activeVersion?.content ?? artifact.content;
  const tableData = useMemo(
    () => activeVersion?.table ?? artifact.table ?? (artifact.kind === 'table' ? parseCsvTable(content) : null),
    [activeVersion?.table, artifact.kind, artifact.table, content],
  );
  const chartData = useMemo(() => {
    if (activeVersion?.chart) return activeVersion.chart;
    if (artifact.chart) return artifact.chart;
    if (artifact.kind !== 'chart') return null;
    try {
      const parsed = JSON.parse(content) as Partial<AgentArtifactChartData>;
      if (parsed && typeof parsed.xKey === 'string' && Array.isArray(parsed.series) && Array.isArray(parsed.data)) {
        return parsed as AgentArtifactChartData;
      }
    } catch {
      return null;
    }
    return null;
  }, [activeVersion?.chart, artifact.chart, artifact.kind, content]);

  const handleCopy = () => {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard?.writeText) {
      void clipboard.writeText(content).then(
        () => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        },
        () => undefined,
      );
    }
  };

  const handleDownload = () => {
    const doc = (globalThis as { document?: Document }).document;
    if (!doc || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    const blob = new Blob([content], { type: mimeTypeFor(artifact.kind) });
    const href = URL.createObjectURL(blob);
    const link = doc.createElement('a');
    link.href = href;
    link.download = defaultFilename(artifact);
    doc.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(href);
  };

  const selectVersion = (id: string) => {
    // The newest is no pick: the one that follows it is shown in its turn.
    setPicked(id === versions[versions.length - 1]?.id ? undefined : { artifact: artifact.id, version: id });
    onVersionChange?.(id);
  };

  const svgSrcDoc = `<!doctype html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:transparent">${content}</body></html>`;

  return (
    <section
      className={className ? `aui-artifact-viewer ${className}` : 'aui-artifact-viewer'}
      aria-label={`Artifact: ${artifact.title}`}
      data-artifact-kind={artifact.kind}
    >
      <header
        className="aui-artifact-head"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--space-2, 8px)',
          padding: 'var(--space-2h, 10px) var(--space-3, 12px)',
          borderBottom: '1px solid var(--line)',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2, 8px)', minWidth: 0 }}>
          <strong style={{ fontSize: 'var(--text-sm, 0.875rem)' }}>{artifact.title}</strong>
          <Badge tone="neutral">{artifact.kind}</Badge>
          {versions.length > 1 ? (
            <select
              aria-label="Artifact version"
              value={activeVersion?.id ?? ''}
              onChange={(e) => selectVersion(e.target.value)}
              style={{
                fontSize: 'var(--text-xs, 0.75rem)',
                background: 'var(--surface)',
                color: 'var(--ink)',
                border: '1px solid var(--line)',
                borderRadius: 'var(--radius-sm, 6px)',
                padding: '2px 6px',
              }}
            >
              {versions.map((ver, idx) => (
                <option key={ver.id} value={ver.id}>
                  {ver.label ?? `v${idx + 1}`}
                </option>
              ))}
            </select>
          ) : null}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--space-1, 4px)' }}>
          {artifact.kind !== 'code' ? (
            <>
              <Button
                size="sm"
                variant={mode === 'preview' ? 'secondary' : 'ghost'}
                aria-pressed={mode === 'preview'}
                onClick={() => setMode('preview')}
              >
                Preview
              </Button>
              <Button
                size="sm"
                variant={mode === 'source' ? 'secondary' : 'ghost'}
                aria-pressed={mode === 'source'}
                onClick={() => setMode('source')}
              >
                Source
              </Button>
            </>
          ) : null}
          <Button size="sm" variant="ghost" onClick={handleCopy}>
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Button size="sm" variant="ghost" onClick={handleDownload}>
            Download
          </Button>
          {onClose ? (
            <Button size="sm" variant="ghost" onClick={onClose} aria-label="Close artifact">
              Close
            </Button>
          ) : null}
        </div>
      </header>

      <div className="aui-artifact-body" style={{ padding: 'var(--space-3, 12px)' }}>
        {mode === 'source' || artifact.kind === 'code' ? (
          <pre className="kit-agent-code" data-lang={artifact.language ?? artifact.kind}>
            <code>{content}</code>
          </pre>
        ) : artifact.kind === 'html' ? (
          <iframe
            title={artifact.title}
            sandbox="allow-scripts"
            srcDoc={content}
            style={{
              width: '100%',
              minHeight: 320,
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-sm, 6px)',
              background: 'var(--surface)',
            }}
          />
        ) : artifact.kind === 'svg' ? (
          <iframe
            title={artifact.title}
            sandbox=""
            srcDoc={svgSrcDoc}
            style={{
              width: '100%',
              minHeight: 260,
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-sm, 6px)',
              background: 'var(--surface)',
            }}
          />
        ) : artifact.kind === 'markdown' ? (
          <div className="kit-agent-msg-body">{renderMarkdownBlocks(content)}</div>
        ) : artifact.kind === 'table' && tableData ? (
          <div className="kit-agent-msg-table-wrap">
            <table className="kit-agent-msg-table">
              <thead>
                <tr>
                  {tableData.columns.map((col, idx) => (
                    <th key={idx}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableData.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {tableData.columns.map((_, cIdx) => (
                      <td key={cIdx}>{String(row[cIdx] ?? '')}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : artifact.kind === 'chart' && chartData ? (
          chartData.chartType === 'line' ? (
            <LineChart data={chartData.data} xKey={chartData.xKey} series={chartData.series} ariaLabel={artifact.title} />
          ) : (
            <BarChart data={chartData.data} xKey={chartData.xKey} series={chartData.series} ariaLabel={artifact.title} />
          )
        ) : (
          <pre className="kit-agent-code">
            <code>{content}</code>
          </pre>
        )}
      </div>
    </section>
  );
}
