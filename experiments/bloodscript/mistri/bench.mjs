/**
 * Forecourt's own rooms, drawn by mistri's renderer and by BloodScript: the drawing alone, then the
 * whole request as a visitor waits on it. `node mistri/bench.mjs`, about half a minute.
 */
import { performance } from 'node:perf_hooks';
import { drawRoom } from './render.mjs';
import { missing, seed, serve, visit } from './forecourt.mjs';

if (missing()) throw new Error(missing());
const real = await import(new URL('../../../packages/mistri/dist/ssr/render.js', import.meta.url).href);
const mount = JSON.stringify({ base: '', apps: [] });
const middle = (all) => all.sort((a, b) => a - b)[Math.floor(all.length / 2)];
const ms = (n) => `${n.toFixed(3)} ms`;

const fixture = seed();
const [react, blood] = await Promise.all([serve(fixture, 'react'), serve(fixture, 'blood')]);
try {
  const paths = ['/vehicles', ...Array.from({ length: 20 }, (_, i) => `/vehicles/${i + 1}`)];
  for (const path of paths) await visit(blood.origin, path);
  const rooms = blood.rooms();
  for (const [name, these] of [
    ['a vehicle', rooms.filter((r) => r.kind === 'record')],
    ['the list', rooms.filter((r) => r.kind === 'list')],
  ]) {
    const took = { react: [], blood: [] };
    for (let i = 0; i < 1500; i += 1) {
      const room = these[i % these.length];
      const at = performance.now();
      await real.renderPublic({ kind: 'room', mount, room });
      const mid = performance.now();
      drawRoom(room);
      const end = performance.now();
      if (i < 500) continue;
      took.react.push(mid - at);
      took.blood.push(end - mid);
    }
    const [a, b] = [middle(took.react), middle(took.blood)];
    console.log(`drawing ${name}: React ${ms(a)}, BloodScript ${ms(b)} (${(a / b).toFixed(1)}x)`);
  }
  for (const [name, these] of [
    ['a vehicle', paths.slice(1)],
    ['the list', paths.slice(0, 1)],
  ]) {
    const took = { react: [], blood: [] };
    for (let i = 0; i < 160; i += 1) {
      // By turns, and each first as often, so a busy moment falls on both.
      for (const by of i % 2 ? ['react', 'blood'] : ['blood', 'react']) {
        const at = performance.now();
        await visit((by === 'react' ? react : blood).origin, these[(i >> 1) % these.length]);
        if (i >= 40) took[by].push(performance.now() - at);
      }
    }
    console.log(`the whole request for ${name}: React ${ms(middle(took.react))}, BloodScript ${ms(middle(took.blood))}`);
  }
} finally {
  await Promise.all([react.stop(), blood.stop()]);
  fixture.remove();
}
