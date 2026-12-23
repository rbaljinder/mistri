/** mistri's renderer with its rooms drawn by the compiled page; every other kind is mistri's own to draw. */
import { appendFileSync, readFileSync } from 'node:fs';
import { loadPage } from '../host.mjs';

const real = await import(new URL('../../../packages/mistri/dist/ssr/render.js', import.meta.url).href);
const built = new URL('../dist/room/', import.meta.url);
const page = await loadPage(readFileSync(new URL('room.wasm', built)), JSON.parse(readFileSync(new URL('room.json', built), 'utf8')));

/** A room as HTML. mistri draws one outside any language, so its one word is always the English. */
export const drawRoom = (room) => (room.kind === 'list' ? page.draw('List', room) : page.draw('Record', { ...room, wayUp: 'Up' }));

export async function renderPublic(input) {
  if (input.kind !== 'room') return real.renderPublic(input);
  const html = drawRoom(input.room);
  // For the test, which has to know who drew what it was sent.
  if (process.env.BS_DRAWN) appendFileSync(process.env.BS_DRAWN, `${JSON.stringify(input.room)}\n`);
  return html;
}

export const renderPublicStream = real.renderPublicStream;
