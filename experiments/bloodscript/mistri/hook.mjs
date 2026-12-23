/**
 * Has a built mistri draw its public rooms with BloodScript, without a change to mistri:
 *
 *   node --import ./mistri/hook.mjs --conditions=mistri-built packages/mistri/dist/server/index.js …
 *
 * The server loads its renderer by address (server/publicRender.ts), so the address is where to step in.
 */
import { registerHooks } from 'node:module';

const OURS = new URL('./render.mjs', import.meta.url).href;

registerHooks({
  resolve(specifier, context, next) {
    const found = next(specifier, context);
    return found.url.endsWith('/dist/ssr/render.js') && context.parentURL !== OURS ? { ...found, url: OURS, format: 'module' } : found;
  },
});
