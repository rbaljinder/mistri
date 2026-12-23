/** mistri's public rooms drawn by BloodScript are the ones mistri draws, on random rooms and on every car Forecourt sells. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { build } from '../bs.mjs';
import { missing, seed, serve, visit } from '../mistri/forecourt.mjs';
import { ROOT } from './fixtures.mjs';
import { random } from './random.mjs';

const skip = missing() || false;
if (!skip) build(join(ROOT, 'mistri/room.page.bs'), { withFiles: [join(ROOT, 'mistri/pictures.blood')] });

const TEXTS = ['', 'A & B', '<i>"x"</i>', "it's", '2024 Mazda · é', 'x'];
const ADDRESSES = [
  '/api/file?table=p&key=%7B%22id%22%3A1%7D&inline=1&variant=thumb',
  '/api/file?table=p&inline=1',
  '/api/file?inline=1',
  '/t/api/file?a=1&w=3&inline=1&f=x&h=ab',
  'https://x.test/a.jpg',
  '/api/file?t=1&inline=10',
  '',
  'javascript:x',
];

test('random rooms are the rooms mistri draws', { skip }, async () => {
  const { drawRoom } = await import('../mistri/render.mjs');
  const real = await import(new URL('../../../packages/mistri/dist/ssr/render.js', import.meta.url).href);
  const mount = JSON.stringify({ base: '', apps: [] });
  const r = random(Number(process.env.BS_SEED ?? 5));
  const text = () => r.pick(TEXTS);
  const maybe = () => r.pick([undefined, ...TEXTS]);
  const some = (n, make) => Array.from({ length: r.upTo(n) }, make);
  const fact = () => ({ label: text(), text: text() });
  const image = () => ({
    src: r.pick(ADDRESSES),
    alt: text(),
    ...(r.chance(2) && { width: 640, height: 480, color: r.pick(['#a0b1c2', ' red ']) }),
  });
  const item = () => ({
    href: r.pick(['/a', '/b?x&y']),
    title: text(),
    value: maybe(),
    badge: maybe(),
    facts: some(3, fact),
    description: maybe(),
    ...(r.chance(2) && { image: image() }),
  });
  for (let i = 0; i < 3000; i += 1) {
    const room = r.chance(2)
      ? { kind: 'list', title: text(), items: some(4, item) }
      : {
          kind: 'record',
          title: text(),
          facts: some(4, fact),
          description: maybe(),
          images: some(4, image),
          ...(r.chance(2) && { up: { href: '/v', label: text() } }),
        };
    assert.equal(drawRoom(room), await real.renderPublic({ kind: 'room', mount, room }), JSON.stringify(room));
  }
});

test('a visitor to Forecourt is sent the same page', { skip }, async () => {
  const fixture = seed();
  const [react, blood] = await Promise.all([serve(fixture, 'react'), serve(fixture, 'blood')]);
  try {
    const paths = ['/vehicles', '/dealers', ...Array.from({ length: 60 }, (_, i) => `/vehicles/${i + 1}`)];
    // When it read the schema and how long its queries took: two servers drawing with React differ in these too.
    const still = (html) => html.replace(/"readAt":"[^"]*"/g, '"readAt":""').replace(/"ms":\d+/g, '"ms":0');
    for (const path of paths) {
      const [want, got] = await Promise.all([visit(react.origin, path), visit(blood.origin, path)]);
      assert.equal(want.status, 200, path);
      assert.ok(want.pane, `${path} is drawn on the server`);
      assert.equal(got.pane, want.pane, path);
      assert.equal(still(got.html), still(want.html), path);
    }
    assert.equal(blood.rooms().length, paths.length, 'BloodScript drew every one');
  } finally {
    await Promise.all([react.stop(), blood.stop()]);
    fixture.remove();
  }
});
