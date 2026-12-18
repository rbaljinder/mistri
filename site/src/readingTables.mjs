/** Label the regular Markdown tables in guides and the changelog at build time.
 * Keep one copy of each value and the real header row, including without JavaScript. */
import { parseFragment, serialize } from 'parse5';

function text(node) {
  return node.value ?? node.childNodes?.map(text).join('') ?? '';
}

function elements(node) {
  return node.childNodes.filter((child) => child.tagName);
}

function annotate(table) {
  const [head, body, extra] = elements(table);
  if (head?.tagName !== 'thead' || body?.tagName !== 'tbody' || extra || elements(head).length !== 1) return;
  const [heading] = elements(head);
  const headers = elements(heading);
  const labels = headers.map((header) => text(header).trim());
  const rows = elements(body);
  // Spans and multi-level headings need their original table layout.
  if (
    !labels.length ||
    labels.some((label) => !label) ||
    headers.some((h) => h.tagName !== 'th') ||
    rows.some((row) => elements(row).length !== headers.length || elements(row).some((cell) => cell.tagName !== 'td')) ||
    [table, head, body, heading, ...headers, ...rows, ...rows.flatMap(elements)].some((node) =>
      node.attrs.some((a) => ['colspan', 'rowspan', 'role'].includes(a.name)),
    )
  )
    return;

  // Explicit roles preserve the table in engines that infer semantics from CSS display.
  const role = (node, value) => node.attrs.push({ name: 'role', value });
  table.attrs.push({ name: 'data-fields', value: '' });
  role(table, 'table');
  role(head, 'rowgroup');
  role(body, 'rowgroup');
  role(heading, 'row');
  for (const header of headers) {
    role(header, 'columnheader');
    if (!header.attrs.some((attr) => attr.name === 'scope')) header.attrs.push({ name: 'scope', value: 'col' });
  }
  for (const row of rows) {
    role(row, 'row');
    elements(row).forEach((cell, index) => {
      role(cell, 'cell');
      cell.attrs.push({ name: 'data-label', value: labels[index] });
    });
  }
}

export function labelTables(html) {
  if (!html.includes('<table')) return html;
  const fragment = parseFragment(html);
  function visit(node) {
    for (const child of elements(node)) {
      if (child.tagName === 'table') annotate(child);
      else visit(child);
    }
  }
  visit(fragment);
  return serialize(fragment);
}
