/**
 * Runs a compiled page: in Node to draw HTML, and in a browser for the Blood functions a page calls.
 * The module imports nothing, so all it can reach is the props it is handed.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What a page answers when its props are not what its component takes. */
export class PropsRefused extends Error {}

/**
 * @param {BufferSource | WebAssembly.Module} wasm
 * @param {{ components: string[] }} manifest The `.json` written beside the module.
 */
export async function loadPage(wasm, manifest) {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
  let running;

  const start = () => {
    const { exports } = new WebAssembly.Instance(module, {});
    return { exports, given: { at: 0, size: 0 }, made: { at: 0, size: 0 } };
  };
  const room = (r, which, size) => {
    const have = r[which];
    if (have.size >= size) return have.at;
    if (have.size) r.exports.blood_free(have.at, have.size);
    const grown = Math.max(size, have.size * 2, 65536);
    const at = r.exports.blood_alloc(grown, 16) >>> 0;
    if (!at) throw new Error('the page is out of memory');
    r[which] = { at, size: grown };
    return at;
  };

  const run = (door, index, input) => {
    const text = JSON.stringify(input);
    running ??= start();
    try {
      const r = running;
      // Three bytes is the most UTF-8 needs for one of JavaScript's characters.
      const given = room(r, 'given', text.length * 3);
      room(r, 'made', 65536);
      const { written } = encoder.encodeInto(text, new Uint8Array(r.exports.memory.buffer, given, r.given.size));
      let length = Number(r.exports[door](index, given, written, r.made.at, r.made.size));
      if (length > r.made.size) {
        room(r, 'made', length);
        length = Number(r.exports[door](index, given, written, r.made.at, r.made.size));
      }
      if (length < 0)
        throw new PropsRefused(`the props are not what this takes, near: ${text.slice(Math.max(0, -length - 21), -length + 20)}`);
      return decoder.decode(new Uint8Array(r.exports.memory.buffer, r.made.at, length));
    } catch (error) {
      // A trap leaves the instance's memory as it fell, so the next call starts a new one.
      if (error instanceof WebAssembly.RuntimeError) running = undefined;
      throw error;
    }
  };

  return {
    components: manifest.components,
    /** A component as HTML, the same text `renderToString` gives for its React twin. */
    draw(component, props = {}) {
      const index = manifest.components.indexOf(component);
      if (index < 0) throw new Error(`no component ${component} (${manifest.components.join(', ')})`);
      return run('bs_draw', index, props);
    },
    /** A function written in Blood, for the React twin (`connect`). */
    call: (index, args) => JSON.parse(run('bs_call', index, args)),
  };
}
