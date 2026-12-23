/**
 * How long a page takes on the server: the compiled page against `react-dom/server` over its React
 * twin, in this process, in production mode. Blood's time takes in writing the props as JSON and
 * reading the HTML back. Both draw the same bytes, checked before anything is timed.
 */
process.env.NODE_ENV = 'production';
const { createElement } = await import('react');
const { renderToString } = await import('react-dom/server');
const { readFileSync, statSync } = await import('node:fs');
const { join, dirname } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const { build } = await import('./bs.mjs');
const { loadPage } = await import('./host.mjs');

const HERE = dirname(fileURLToPath(import.meta.url));
const { dir } = build(join(HERE, 'examples/directory.page.bs'));
const wasm = readFileSync(join(dir, 'directory.wasm'));
const page = await loadPage(wasm, JSON.parse(readFileSync(join(dir, 'directory.json'), 'utf8')));
const { Directory } = await import(join(dir, 'directory.js'));

const props = (n) => ({
  title: 'Cars & vans',
  items: Array.from({ length: n }, (_, i) => ({
    id: i,
    title: `Corolla "LE" ${2000 + (i % 25)}`,
    price: 9000 + i * 37,
    city: i % 3 ? 'Austin' : null,
    sold: i % 7 === 0,
    tags: i % 2 ? ['AWD', 'Hybrid'] : [],
  })),
});

const MS = 700;
const median = (draw) => {
  for (const until = performance.now() + MS; performance.now() < until;) draw();
  const took = [];
  for (const until = performance.now() + MS; performance.now() < until;) {
    const from = performance.now();
    draw();
    took.push(performance.now() - from);
  }
  return took.sort((a, b) => a - b)[took.length >> 1];
};

console.log(`node ${process.version}, module ${(statSync(join(dir, 'directory.wasm')).size / 1024).toFixed(0)} KB\n`);
console.log('items     HTML      React      Blood    faster');
for (const n of [1, 20, 200, 2000]) {
  const given = props(n);
  const html = renderToString(createElement(Directory, given));
  if (page.draw('Directory', given) !== html) throw new Error('the two drew different pages');
  // Each goes first once, so neither has the warmer process.
  const a = [median(() => renderToString(createElement(Directory, given))), median(() => page.draw('Directory', given))];
  const b = [median(() => page.draw('Directory', given)), median(() => renderToString(createElement(Directory, given)))];
  const react = (a[0] + b[1]) / 2;
  const blood = (a[1] + b[0]) / 2;
  const say = (ms) => (ms < 1 ? `${(ms * 1000).toFixed(1)} µs` : `${ms.toFixed(2)} ms`).padStart(10);
  console.log(
    `${String(n).padStart(5)} ${`${(html.length / 1024).toFixed(1)} KB`.padStart(9)} ${say(react)} ${say(blood)} ${(react / blood).toFixed(1).padStart(8)}×`,
  );
}
