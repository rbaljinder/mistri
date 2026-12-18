/** Build the embed stylesheet from the same tokens and primitives as the kit.
 * Scope after resolving imports, so document selectors cannot affect the host.
 */
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

export async function agentStyles() {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../packages/agent-ui/src/style.css', import.meta.url))],
    bundle: true,
    minify: true,
    write: false,
  });
  const css = outputFiles[0].text.replaceAll(':root', ':scope');
  return `@scope ([data-agent-ui]) { ${css} }\n`;
}
