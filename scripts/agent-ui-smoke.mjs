/** Verify the standalone workspace in two shadow roots, with no host CSS dependencies. */
import { build } from 'esbuild';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { agentStyles } from './agent-ui-styles.mjs';

const built = process.argv.includes('--built');
const css = built ? readFileSync('packages/agent-ui/dist/style.css', 'utf8') : await agentStyles();
async function bundle(contents, external = []) {
  const { outputFiles } = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'jsx' },
    jsx: 'automatic',
    outfile: 'embed.js',
    external,
    conditions: built ? ['mistri-built'] : [],
    minify: true,
    bundle: true,
    write: false,
    format: external.length ? 'esm' : 'iife',
    platform: 'browser',
  });
  return outputFiles.find((file) => file.path.endsWith('.js')).text;
}
const composer = await bundle("export {AgentComposer} from '@mistriwork/agent-ui'", ['react', 'react-dom']);
console.log(
  'AgentComposer JS excluding React',
  composer.length,
  'characters,',
  gzipSync(composer).length,
  'gzip bytes. Workspace CSS',
  gzipSync(css).length,
  'gzip bytes.',
);
const code = await bundle(`
 import {createRoot} from 'react-dom/client';
 import {SessionTree, AgentComposer, AgentThread, ApprovalQueue, DiffView, BudgetMeter} from '@mistriwork/agent-ui';
 const noop=()=>{};
 for(const host of document.querySelectorAll('main')){
  const shadow=host.attachShadow({mode:'open'});
  const style=document.createElement('style');
  style.textContent=window.stylesheet;
  const root=document.createElement('section');
  root.setAttribute('data-agent-ui','');
  root.dataset.theme=host.id;
  shadow.append(style,root);
  createRoot(root).render(<>
   <SessionTree sessions={[{id:'one',title:'One',status:'running'}]} onSelect={noop}/>
   <AgentComposer value='Draft' onValueChange={noop} attachments={[{id:'f', label:'Source'}]}/>
   <AgentThread messages={[{id:'one', role:'assistant',content:'Reviewing'}]}/>
   <ApprovalQueue approvals={[{id:'request',tool:'Review',summary:'Edit'}]} onApprove={noop} onDeny={noop}/>
   <DiffView diff={'--- a/demo\\n+++ b/demo\\n@@ -1 +1 @@\\n-before\\n+after'}/>
   <BudgetMeter usage={{inputTokens:2,outputTokens:3}} budget={{maxTokens:10}}/>
  </>);
 }
`);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setContent(
    '<style>header{height:121px}input{color:rgb(1, 2, 3)}</style><header>Host</header><input data-slot="input"><main id="light"></main><main id="dark"></main>',
  );
  await page.evaluate((text) => {
    globalThis.window.stylesheet = text;
  }, css);
  await page.addScriptTag({ content: code });
  await page.locator('#dark textarea').waitFor({ timeout: 8000 });
  for (const scheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: scheme });
    const samples = await page.evaluate(() =>
      [...globalThis.document.querySelectorAll('main')].map((host) => {
        const root = host.shadowRoot.querySelector('section');
        const sheet = globalThis.getComputedStyle(root);
        const dot = root.querySelector('.nx-status-dot');
        const gauge = root.querySelector('.nx-gauge-track, [data-slot="meter-track"], .meter-track');
        const header = root.querySelector('header');
        return {
          surface: sheet.getPropertyValue('--surface').trim(),
          background: sheet.backgroundColor,
          ink: sheet.color,
          dot: dot && globalThis.getComputedStyle(dot).width,
          gauge: gauge?.getBoundingClientRect().height,
          header: header?.offsetHeight,
        };
      }),
    );
    console.log(scheme, samples);
    assert.notEqual(samples[0].surface, samples[1].surface);
    assert.notEqual(samples[0].ink, samples[1].ink);
    assert.notEqual(samples[0].background, samples[1].background);
    for (const sample of samples) {
      assert.ok(sample.surface && sample.dot && sample.dot !== 'auto' && sample.gauge > 0);
      assert.notEqual(sample.header, 121);
    }
  }
  await page.addStyleTag({ content: css });
  assert.deepEqual(
    await page.evaluate(() => [
      globalThis.document.querySelector('header').offsetHeight,
      globalThis.getComputedStyle(globalThis.document.querySelector('input')).color,
      globalThis.getComputedStyle(globalThis.document.documentElement).getPropertyValue('--ink'),
    ]),
    [121, 'rgb(1, 2, 3)', ''],
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
