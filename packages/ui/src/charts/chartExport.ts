/**
 * Pure zero-React chart export helpers (`exportChartCsv`, `exportChartSvg`).
 * Re-exported from `@mistriwork/ui/charts.js` so headless hosts and dashboards
 * can export chart datasets or standalone SVG graphics cleanly.
 */

export interface ChartCsvColumn {
  readonly key: string;
  readonly label?: string;
}

function escapeCsvCell(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const text = String(raw);
  const needsQuote = /[",\r\n]/.test(text);
  return needsQuote ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Serialize tabular chart data into RFC 4180 CSV text. */
export function exportChartCsv(data: ReadonlyArray<Readonly<Record<string, unknown>>>, columns: ReadonlyArray<ChartCsvColumn>): string {
  const header = columns.map((c) => escapeCsvCell(c.label ?? c.key)).join(',');
  const rows = data.map((row) => columns.map((c) => escapeCsvCell(row[c.key])).join(','));
  return [header, ...rows].join('\r\n');
}

/**
 * Serialize a rendered `<svg>` chart element into a standalone SVG XML document string,
 * inlining computed `stroke`/`fill`/`color` values when CSS custom properties are present.
 */
export function exportChartSvg(svg: SVGSVGElement | null): string {
  if (!svg) return '';
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const srcNodes = [svg, ...svg.querySelectorAll('*')];
    const dstNodes = [clone, ...clone.querySelectorAll('*')];
    const len = Math.min(srcNodes.length, dstNodes.length);
    for (let i = 0; i < len; i++) {
      const src = srcNodes[i]!;
      const dst = dstNodes[i]!;
      const stroke = dst.getAttribute('stroke');
      const fill = dst.getAttribute('fill');
      if ((stroke && stroke.includes('var(')) || (fill && fill.includes('var('))) {
        const computed = window.getComputedStyle(src);
        if (stroke && stroke.includes('var(') && computed.stroke) dst.setAttribute('stroke', computed.stroke);
        if (fill && fill.includes('var(') && computed.fill) dst.setAttribute('fill', computed.fill);
      }
    }
  }
  if (typeof XMLSerializer !== 'undefined') {
    return new XMLSerializer().serializeToString(clone);
  }
  return clone.outerHTML;
}
