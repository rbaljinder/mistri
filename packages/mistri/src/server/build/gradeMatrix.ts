/**
 * `grade --theme all [--palette all] [--as all]` said as one table: a row per theme, palette and role, a column per
 * window, each cell ✓ or its count of findings; under it, each failing cell's first finding with its promise, and
 * where a theme's color caused it, the token and a value that passes. Pure, so it is tested without a browser.
 */
import { WINDOWS, type GradeFinding, type Judged } from './gradeJudge.js';

/** One row of the matrix: the windows it was graded in, and its findings merged as a run merges them. */
export interface MatrixRow {
  theme: string;
  palette: string;
  /** The role signed in as, `signed-out`, or `everyone` for an App with no sign-in. */
  role: string;
  windows: readonly string[];
  findings: readonly GradeFinding[];
  /** Number of page-window captures graded for this row (excluding out-of-scope refusals). */
  captures?: number;
  /** Row score (0–100) from `scoreOf(findings, captures)`, when computed. */
  score?: number;
  /** Pages correctly refused (403) for this role and excluded from findings/captures. */
  outOfScope?: number;
}

const labelOf = (row: MatrixRow) => `${row.theme}/${row.palette}/${row.role}`;

const findingText = (finding: GradeFinding, passing: (token: NonNullable<Judged['token']>) => string | undefined): string => {
  const token = finding.token;
  return token ? `${token.path.replace(/^[\w-]+\./, '')} ${token.value}${passing(token) ? ` → ${passing(token)}` : ''}` : finding.message;
};

/** The table: a header of windows, then a row each; `·` where a row was not graded in a window (a palette's desk). */
export function matrixTable(rows: readonly MatrixRow[]): string[] {
  if (!rows.length) return [];
  const width = Math.max(...rows.map((row) => labelOf(row).length)) + 3;
  const withScore = rows.some((row) => row.score !== undefined);
  const columns = [...WINDOWS.map((window) => window.label), ...(withScore ? ['score'] : [])];
  const colWidth = (col: string) => (col === 'score' ? Math.max(col.length, '100/100'.length) : col.length);
  const line = (label: string, cells: readonly string[]) =>
    `${label.padEnd(width)}${cells.map((cell, i) => `${i ? '  ' : ''}${cell.padStart(colWidth(columns[i]!))}`).join('')}`;
  return [
    line('', columns),
    ...rows.map((row) =>
      line(labelOf(row), [
        ...WINDOWS.map((window) => {
          if (!row.windows.includes(window.label)) return '·';
          const n = row.findings.filter((finding) => finding.windows.includes(window.label)).length;
          return n ? String(n) : '✓';
        }),
        ...(withScore ? [row.score === undefined ? '·' : `${row.score}/100`] : []),
      ]),
    ),
  ];
}

/**
 * Each failing cell's first finding, one line: `C2 faint-edge cadence/default/manager 390 /parts — colors.light.lineControl
 * #c9c1d6 → #8a7fa0`. A theme's color says its token (the row names the theme) and the value `passing` finds of its
 * hue; any other finding says its message.
 */
export function matrixLines(rows: readonly MatrixRow[], passing: (token: NonNullable<Judged['token']>) => string | undefined): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    for (const window of WINDOWS.map((each) => each.label)) {
      const first = row.findings.find((finding) => finding.windows.includes(window));
      if (!first) continue;
      lines.push(
        `${first.promise ? `${first.promise} ` : ''}${first.code} ${labelOf(row)} ${window} ${first.page} — ${findingText(first, passing)}`,
      );
    }
  }
  return lines;
}

/**
 * Every finding across every row (both errors and warnings), one line each, so the text output of `grade --as all` /
 * `--theme all` itemises every error and warning counted in the table and summary instead of hiding all but one per cell.
 */
export function matrixFindingLines(
  rows: readonly MatrixRow[],
  passing: (token: NonNullable<Judged['token']>) => string | undefined,
): string[] {
  const lines: string[] = [];
  for (const row of rows) {
    const ordered = [
      ...row.findings.filter((finding) => finding.severity === 'error'),
      ...row.findings.filter((finding) => finding.severity !== 'error'),
    ];
    for (const finding of ordered) {
      const level = finding.severity === 'warning' ? 'warning: ' : '';
      const windows = finding.windows.join(',');
      lines.push(
        `${level}${finding.promise ? `${finding.promise} ` : ''}${finding.code} ${labelOf(row)} ${windows} ${finding.page} — ${findingText(finding, passing)}`,
      );
    }
  }
  return lines;
}
