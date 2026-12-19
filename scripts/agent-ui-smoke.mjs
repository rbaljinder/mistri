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
const dashboard = await bundle(
  `
  import {StatCard} from '@mistriwork/ui';
  export function UsageCard(){
    return <StatCard label={<><span aria-hidden="true">◉</span> Active agents</>} value="4" secondaryValue="/ 6"
      caption="$0.56 per minute" sparkline={<svg viewBox="0 0 64 22" width="64" height="22" aria-hidden="true">
        <path d="M0 20H12V12H24V16H36V8H48V10H56V2H64" stroke="currentColor" fill="none"/>
      </svg>}/>;
  }
`,
  ['react', 'react-dom'],
);
console.log('StatCard example excluding React and CSS', Buffer.byteLength(dashboard), 'bytes,', gzipSync(dashboard).length, 'gzip bytes.');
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
 import {SessionTree, AgentComposer, AgentThread, ApprovalQueue, DiffView, BudgetMeter,PlanView} from '@mistriwork/agent-ui';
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
   <PlanView steps={[{id:'step', title:'Review',status:'completed'}]}/>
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
  const backgrounds = () =>
    page
      .locator('main')
      .evaluateAll((hosts) => hosts.map((host) => globalThis.getComputedStyle(host.shadowRoot.querySelector('section')).backgroundColor));
  const [light, dark] = await backgrounds();
  await page.locator('#light').evaluate((host) => {
    host.shadowRoot.querySelector('section').dataset.theme = 'dark';
  });
  assert.deepEqual(await backgrounds(), [dark, dark]);
  await page.locator('#light').evaluate((host) => {
    host.shadowRoot.querySelector('section').dataset.theme = 'light';
  });
  assert.deepEqual(await backgrounds(), [light, dark]);
  await page.addStyleTag({ content: css });
  assert.deepEqual(
    await page.evaluate(() => [
      globalThis.document.querySelector('header').offsetHeight,
      globalThis.getComputedStyle(globalThis.document.querySelector('input')).color,
      globalThis.getComputedStyle(globalThis.document.documentElement).getPropertyValue('--ink'),
    ]),
    [121, 'rgb(1, 2, 3)', ''],
  );
  await page.setContent(
    '<style>body {margin:0}main {width:min(400px,100%);height:590px;display:flex;flex-direction:column}</style><main data-agent-ui data-theme="light" data-density="compact"></main>',
  );
  await page.addStyleTag({ content: css });
  await page.addScriptTag({
    content: await bundle(`
    import {createRoot} from 'react-dom/client';
    import {useState} from 'react';
    import {Tabs} from '@mistriwork/ui';
    import {SessionTree,AgentComposer,AgentActivity,SessionHeader} from '@mistriwork/agent-ui';
    const titles=['Auth refactor','Dashboard UI','API integration','Database migration','Test coverage','Update docs'];
    const sessions=titles.map((title,i)=>({
      id:String(i), title, model:'Model '+(i+1), branch:'feat/'+('feature'.repeat(12)), durationLabel:'5m',
      status:i===3?'waiting_approval':'running',pendingApprovals:i===3?1:0,
      repositories:['one','two'].map(id=>({id,name:'api',path:'/'+id+'/api'})),
      children:(i===0?['Inspect','Check']:i===1?['Chart']:[]).map(id=>({id,title:id,status:'running'}))
    }));
    function Demo(){
      const [id,select]=useState('0');
      const [draft,edit]=useState('');
      const [count,setCount]=useState(30);
      window.append=()=>setCount(n=>n+1);
      return <>
        <main>
        <SessionTree sessions={sessions} selectedId={id} onSelect={select} density="compact" defaultCollapsed
          slots={{leading:node=><span style={{width:40,height:40}}>{node.title[0]}</span>,
             secondary:node=>node.model,trailing:node=><><span>{node.status==='running'?'Running':'Waiting'}</span><span>$4.28</span></>}}/>
        </main>
        <SessionHeader title="Auth refactor" folder={'/src/'+ 'long'.repeat(45)} usage={0}/>
        <div style={{padding:20}}><Tabs variant="underline" ariaLabel="Detail views" listInset="20px" hideIconsOnNarrow
          items={['Activity','Subagents','Files','Diff'].map((label,i)=>({label,value:label,icon:'◆',count:i===1?2:i===2?6:undefined,content:label+' panel'}))}/></div>
        <AgentActivity follow events={Array.from({length:count},(_,i)=>({id:String(i),title:'Edit '+i}))}/>
        <AgentComposer pendingDecision={count>30} variant="integrated" value={draft} onValueChange={edit} action="review" onSubmit={()=>{}}
          toolbar={<><input aria-label="Folder"/><select aria-label="Provider"><option>Provider</option></select></>}
          draftStatus="Saved"/>
      </>
    }
    const root=document.querySelector('main');
    const host=document.createElement('section');
    host.setAttribute('data-agent-ui','');
    host.dataset.theme='light';
    host.dataset.density='compact';
    host.style.setProperty('--agent-activity-height','120px');
    root.replaceWith(host);
    createRoot(host).render(<Demo/>);
  `),
  });
  await page.getByRole('tree').waitFor({ timeout: 8000 });
  for (const [width, height] of [
    [1376, 940],
    [1024, 768],
    [688, 470],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    const geometry = await page.evaluate(() => {
      const rail = globalThis.document.querySelector('main').getBoundingClientRect();
      const rows = [...globalThis.document.querySelectorAll('[role=treeitem]')];
      return [
        globalThis.document.documentElement.scrollWidth,
        rows.length,
        rows.every((row) => row.getBoundingClientRect().bottom <= rail.bottom + 1),
        new Set(rows.map((row) => row.querySelector('[part=session-trailing]').getBoundingClientRect().right)).size,
      ];
    });
    assert.deepEqual(geometry, [width, 6, true, 1]);
  }
  await page.keyboard.press('Tab');
  const first = page.getByRole('treeitem', { name: 'Auth refactor' });
  assert.ok(
    await first.evaluate((el) => el.matches(':focus-visible') && globalThis.getComputedStyle(el.firstElementChild).outlineStyle !== 'none'),
  );
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('treeitem', { name: 'Dashboard UI' }).getAttribute('aria-selected'), 'true');
  const tabs = page.getByRole('tablist', { name: 'Detail views' });
  const tabLayout = await tabs.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const buttons = [...el.querySelectorAll('[role=tab]')];
    return [
      Math.round(bounds.width),
      buttons.length,
      buttons.every((tab) => tab.getBoundingClientRect().right <= bounds.right && tab.getBoundingClientRect().left >= bounds.left),
      el.querySelectorAll('[part=tab-count]').length,
      [...el.querySelectorAll('[part=tab-icon]')].every((icon) => !icon.getBoundingClientRect().width),
    ];
  });
  assert.deepEqual(tabLayout, [390, 4, true, 2, true]);
  await tabs.getByRole('tab').first().focus();
  await page.keyboard.press('ArrowRight');
  const second = tabs.getByRole('tab').nth(1);
  await page.waitForFunction(
    () =>
      globalThis.document.activeElement?.getAttribute('role') === 'tab' &&
      globalThis.document.activeElement.textContent.includes('Subagents'),
    null,
    { timeout: 4000 },
  );
  assert.ok(await second.evaluate((el) => el.matches(':focus-visible') && parseFloat(globalThis.getComputedStyle(el).outlineOffset) < 0));
  const editor = page.getByRole('textbox', { name: 'Message' });
  await editor.fill('Keep this draft');
  await page.locator('[data-agent-ui]').evaluate((el) => {
    el.dataset.theme = 'dark';
  });
  assert.equal(await editor.inputValue(), 'Keep this draft');
  assert.ok(await editor.evaluate((el) => el.matches(':focus')));
  assert.deepEqual(
    await editor.evaluate((el) => [
      globalThis.getComputedStyle(el).borderTopWidth,
      globalThis.getComputedStyle(el.closest('form')).outlineStyle,
    ]),
    ['0px', 'solid'],
  );
  assert.equal(await page.getByRole('button', { name: 'Review' }).isEnabled(), true);
  const activity = page.getByRole('list', { name: 'Activity' });
  await activity.evaluate((el) => {
    el.scrollTop = 100;
  });
  await activity.evaluate(
    () => new Promise((resolve) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => resolve()))),
  );
  const top = await activity.evaluate((el) => el.scrollTop);
  assert.ok(top > 0);
  await page.evaluate(() => globalThis.window.append());
  await page.getByText('Edit 30', { exact: true }).waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await activity.evaluate((el) => el.scrollTop), top);
  assert.ok(await editor.evaluate((el) => el.matches(':focus')));
  assert.equal(await editor.inputValue(), 'Keep this draft');
  assert.equal(await page.getByRole('button', { name: 'Review' }).isDisabled(), true);
  const nav = await browser.newPage({ viewport: { width: 900, height: 680 } });
  nav.on('pageerror', (e) => errors.push(e.message));
  await nav.setContent('<main data-agent-ui style="min-height:3000px"></main>');
  await nav.addStyleTag({ content: css });
  await nav.evaluate(() => globalThis.scrollTo(0, 480));
  await nav.addScriptTag({
    content: await bundle(`
    import {createRoot} from 'react-dom/client';
    import {CommandPalette} from '@mistriwork/agent-ui';
    import {StatCard} from '@mistriwork/ui';
    const root=createRoot(document.querySelector('main'));
    const short=[{id:'monitor',label:'Monitor',group:'Agents'},{id:'review',label:'Review',group:'Delivery'},{id:'discovery',label:'Discovery',group:'Agents'}];
    const long=Array.from({length:40},(_,i)=>({id:String(i),label:'View '+i}));
    function show(items){
      root.render(<CommandPalette open items={items} onSelect={v=>window.choice=v.id} onOpenChange={()=>{}}/>);
    }
    window.more=()=>show(long);
    window.scoped=()=>{
      const scopes=['All','Mission','Agents','Projects','Delivery','Knowledge'].map((label,i)=>({id:i?label:'',label}));
      const open=()=>root.render(<><button onClick={open}>Open search</button>
        <CommandPalette open scopes={scopes} items={long.map((item,i)=>({...item,group:i%2?'Agents':'Mission'}))}
          onSelect={v=>window.choice=v.id} onOpenChange={()=>window.scoped()}/></>);
      root.render(<><button onClick={open}>Open search</button></>);
    };
    window.activations=0;
    window.card=()=>root.render(<StatCard valueFirst label="Blocked" value="17" caption="Open dependencies"
      onActivate={()=>window.activations++}/>);
    show(short);
  `),
  });
  const input = nav.getByRole('combobox', { name: 'Search commands' });
  await input.waitFor({ timeout: 5000 });
  async function assertActive(label, scroll = 480) {
    assert.deepEqual(
      await input.evaluate((el) => {
        const list = el.ownerDocument.getElementById(el.getAttribute('aria-controls'));
        const row = el.ownerDocument.getElementById(el.getAttribute('aria-activedescendant'));
        const bounds = list.getBoundingClientRect(),
          rect = row.getBoundingClientRect();
        return [
          el.matches(':focus'),
          list.contains(row),
          row.getAttribute('aria-selected'),
          row.textContent,
          rect.top >= bounds.top && rect.bottom <= bounds.bottom,
          globalThis.scrollY,
        ];
      }),
      [true, true, 'true', label, true, scroll],
    );
  }
  await assertActive('Monitor');
  await nav.keyboard.press('ArrowDown');
  await assertActive('Discovery');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.equal(await nav.evaluate(() => globalThis.window.choice), undefined);
  await nav.keyboard.press('Enter');
  assert.equal(await nav.evaluate(() => globalThis.window.choice), 'discovery');
  await nav.evaluate(() => globalThis.window.more());
  await nav.getByText('View 39').waitFor({ state: 'attached', timeout: 5000 });
  for (let i = 0; i < 30; i++) await nav.keyboard.press('ArrowDown');
  await assertActive('View 30');
  for (let i = 30; i < 40; i++) await nav.keyboard.press('ArrowDown');
  await assertActive('View 0');
  await nav.keyboard.press('ArrowUp');
  await assertActive('View 39');
  await input.fill('absent');
  assert.equal(await input.getAttribute('aria-activedescendant'), null);
  await nav.evaluate(() => globalThis.window.card());
  const action = nav.getByRole('button', { name: 'Blocked', exact: true });
  await action.focus({ timeout: 5000 });
  await action.press('Enter');
  await action.press('Space');
  const figure = await nav.locator('[part="stat-figure"]').boundingBox();
  await nav.mouse.click(figure.x + 2, figure.y + 2);
  assert.equal(await nav.evaluate(() => globalThis.window.activations), 3);
  await nav.setViewportSize({ width: 390, height: 744 });
  await nav.evaluate(() => globalThis.window.scoped());
  const openSearch = nav.getByRole('button', { name: 'Open search' });
  await openSearch.click({ timeout: 5000 });
  await input.fill('View');
  const scopes = nav.getByRole('group', { name: 'Search scope' });
  assert.equal(await scopes.locator('button').evaluateAll((els) => new Set(els.map((el) => el.offsetTop)).size), 2);
  await scopes.getByRole('button', { name: 'Agents' }).press('Enter');
  assert.equal(await input.inputValue(), 'View');
  assert.equal(await nav.getByRole('option').count(), 20);
  await nav.keyboard.press('ArrowUp');
  await assertActive('View 39', await nav.evaluate(() => globalThis.scrollY));
  assert.ok(await scopes.getByRole('button', { name: 'Agents', pressed: true }).isVisible());
  await nav.keyboard.press('Escape');
  await input.waitFor({ state: 'detached', timeout: 5000 });
  assert.ok(await openSearch.evaluate((el) => el.matches(':focus')));
  // A light-DOM dashboard uses the complete UI sheet, independently of the agent scope.
  const board = await browser.newPage({ viewport: { width: 1060, height: 680 }, reducedMotion: 'reduce' });
  board.setDefaultTimeout(5000);
  board.on('pageerror', (e) => errors.push(e.message));
  await board.setContent('<style>* {box-sizing:border-box}</style><main></main>');
  const sheet = await build({
    entryPoints: [built ? 'packages/ui/dist/style.css' : 'packages/ui/src/style.css'],
    bundle: true,
    write: false,
  });
  await board.addStyleTag({ content: sheet.outputFiles[0].text });
  await board.addScriptTag({
    content: await bundle(`
    import {createRoot} from 'react-dom/client';
    import {useState} from 'react';
    import {NavigationGroup,ProgressSummary,Badge,ButtonLink,ScrollArea} from '@mistriwork/ui';
    import {KanbanBoard,DataTable} from '@mistriwork/ui/views.js';
    import {useRef} from 'react';
    const columns=['Agent','Input','Cached input','Output','Est. spend','Rate','Context'].map((header,i)=>({
      id:'c'+i,header,accessor:r=>r[i],mono:!!i,align:i?'right':'left',cell:i?undefined:r=><a href="#agent">{r[0]}</a>
    }));
    const usage={columns,density:'compact',data:[['Session validator · subagent',20800,8000,4200,'$0.14','$0.03/min','12%'],
      ['Authorisation migration and repository verification',0,null,19,'$0.01','$0.00/min','0%']],getRowId:r=>r[0]};
    function Dashboard(){
      const selected=useRef(null);
      const [title,setTitle]=useState('Verify project');
      return <>
        <NavigationGroup ariaLabel="Views"><ButtonLink href="/board">Board</ButtonLink><ButtonLink href="/review">Review</ButtonLink></NavigationGroup>
        <ProgressSummary status={<Badge dot tone="warning">Blocked</Badge>} value={2} max={4} label="Two completed"
          empty="None" actions={<ButtonLink href="/dependencies">Dependencies</ButtonLink>}/>
        <KanbanBoard cardLayout="dense" cards={[{title,id:'task',priority:'high',assignee:{name:'Ada Stone'},dueDate:'Jan 12',metadata:'3 comments'}]}
          columns={[{id:'start',title:'Start'},{id:'done',title:'Done'},{id:'full',title:'Full',wipLimit:0}]}
          onTitleChangeRequest={(_,value)=>setTitle(value)}/>
        <DataTable {...usage} ariaLabel="Usage"/>
        <DataTable {...usage} ariaLabel="Grouped" cardLayout={{primary:'c0',columns:3,order:['c4','c5','c6']}} summary={{c0:'Total',c1:20800}}/>
        <DataTable {...usage} ariaLabel="Compare" mobileLayout="scroll"/>
        <ScrollArea ariaLabel="Graph" orientation="horizontal" navigation={{previousLabel:'Previous',nextLabel:'Next',selected:{label:'Locate',ref:selected}}}>
          <div style={{width:1800}}><span ref={selected} style={{marginLeft:910}}>API-155</span></div>
        </ScrollArea>
      </>;
    }
    createRoot(document.querySelector('main')).render(<Dashboard/>);
  `),
  });
  const edit = board.getByRole('button', { name: 'Edit title: Verify project' });
  await edit.click();
  const field = board.getByRole('textbox', { name: 'Edit title' });
  await field.fill('Updated title');
  await field.press('Enter');
  const changed = board.getByRole('button', { name: 'Edit title: Updated title' });
  await changed.waitFor();
  assert.ok(await changed.evaluate((el) => el.matches(':focus')));
  const grip = board.getByRole('button', { name: 'Move Updated title' });
  await grip.press('Space');
  await board.locator('[data-list="full"][data-refuses]').waitFor();
  await board.keyboard.press('ArrowRight');
  await board.locator('[data-list="done"] [data-carried]').first().waitFor();
  await board.keyboard.press('Space');
  await board.locator('[data-list="done"] [data-slot="transfer-item"]:not([data-carried])').waitFor();
  // A themed copy leaves its original subtree during a pointer drag.
  await board.addStyleTag({ content: 'main .nx-kanban-card-title { color: rgb(12, 53, 85) }' });
  for (const lane of ['full', 'start']) {
    const source = await grip.boundingBox();
    const target = await board.locator('[data-list="' + lane + '"]').boundingBox();
    await board.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
    await board.mouse.down();
    await board.mouse.move(source.x - 12, source.y);
    const preview = board.locator('[data-drag-preview] .nx-kanban-card-title');
    await preview.waitFor();
    assert.equal(await preview.evaluate((el) => globalThis.getComputedStyle(el).color), 'rgb(12, 53, 85)');
    await board.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 6 });
    await board.mouse.up();
    await board
      .locator('[data-list="' + (lane === 'full' ? 'done' : 'start') + '"] [data-slot="transfer-item"]:not([data-carried])')
      .waitFor();
  }
  await board.getByRole('link', { name: 'Board' }).press('End');
  assert.ok(await board.getByRole('link', { name: 'Review' }).evaluate((el) => el.matches(':focus')));
  await board.setViewportSize({ width: 1376, height: 900 });
  const usage = board.getByRole('table', { name: 'Usage' });
  const agent = usage.getByRole('link').first();
  await agent.focus();
  for (const width of [722, 360, 722, 360]) {
    await board.locator('main').evaluate((el, w) => (el.style.width = w + 'px'), width);
    await board.waitForFunction(
      (narrow) => !!globalThis.document.querySelector('[data-grouped] tbody tr')?.style.gridTemplateColumns === narrow,
      width === 360,
    );
    assert.ok(await agent.evaluate((el) => el.matches(':focus')));
    for (const name of ['Usage', 'Grouped']) {
      assert.ok(
        await board.getByRole('table', { name }).evaluate((table) => {
          const panel = table.closest('main').getBoundingClientRect();
          return [...table.querySelectorAll('tbody td,tfoot td')].every((cell) => {
            const box = cell.getBoundingClientRect();
            return (
              box.left >= panel.left - 1 &&
              box.right <= panel.right + 1 &&
              cell.scrollWidth <= cell.clientWidth + 1 &&
              cell.ownerDocument.getElementById(cell.headers)?.textContent === cell.dataset.label
            );
          });
        }),
        name + ' at ' + width,
      );
    }
    const stacked = await board.locator('.nx-kanban-lane').evaluateAll((lanes) => lanes[1].offsetTop > lanes[0].offsetTop);
    assert.equal(stacked, width === 360);
  }
  assert.ok(
    await board.getByRole('table', { name: 'Compare' }).evaluate((el) => el.parentElement.scrollWidth > el.parentElement.clientWidth),
  );
  assert.ok(
    await board
      .getByRole('table', { name: 'Grouped' })
      .evaluate((el) => el.tBodies[0].rows[0].offsetHeight < el.ownerDocument.querySelector('tbody tr').offsetHeight),
  );
  const previous = board.getByRole('button', { name: 'Previous', exact: true }),
    next = board.getByRole('button', { name: 'Next', exact: true });
  assert.ok(await previous.isDisabled());
  for (let i = 0; i < 10; i++) {
    if (await next.isDisabled()) break;
    const previousPosition = await next.evaluate((el) => el.parentElement.textContent);
    await next.click();
    await board.waitForFunction(
      (text) => globalThis.document.querySelector('[role="group"][aria-label="Graph"]').textContent !== text,
      previousPosition,
    );
  }
  await board.getByText('100%', { exact: true }).waitFor();
  assert.ok(await next.isDisabled());
  await previous.click();
  await board.getByRole('button', { name: 'Locate' }).click();
  assert.ok(
    await board.getByText('API-155').evaluate((el) => {
      const region = el.closest('[role="region"]').getBoundingClientRect(),
        rect = el.getBoundingClientRect();
      return rect.left >= region.left && rect.right <= region.right;
    }),
  );
  await board.locator('main').evaluate((el) => (el.style.width = ''));
  for (const width of [390, 320]) {
    await board.setViewportSize({ width, height: 760 });
    assert.ok(
      await board.evaluate(() => {
        const doc = globalThis.document;
        return (
          doc.documentElement.scrollWidth <= globalThis.innerWidth &&
          [...doc.querySelectorAll('.nx-kanban-edit,.nx-kanban-card-grip')].every((el) => el.getBoundingClientRect().width >= 44) &&
          [...doc.querySelectorAll('[data-slot="progress-summary"],.nx-kanban-card,.nx-kanban-card-top')].every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          )
        );
      }),
    );
  }
  // A split panel on a wide desktop has the same constraints as a phone.
  await board.setViewportSize({ width: 1376, height: 920 });
  await board.setContent('<style>*{box-sizing:border-box}</style><main></main>');
  await board.addStyleTag({ content: sheet.outputFiles[0].text });
  await board.addScriptTag({
    content: await bundle(`
    import {createRoot} from 'react-dom/client';
    import {KanbanBoard} from '@mistriwork/ui/views.js';
    import {Alert} from '@mistriwork/ui/primitives/feedback.js';
    import {Button} from '@mistriwork/ui';
    const columns=['Planned','Building','Blocked','Review','Done'].map(id=>({id,title:id}));
    createRoot(document.querySelector('main')).render(<>
      <Alert tone="critical" description="The adapter stopped. Inspect the checkout before retrying."
        action={<Button size="sm">Review your recovery options before retrying</Button>} onDismiss={()=>{}} />
      <KanbanBoard laneLayout="wrap" minLaneWidth={240} cardLayout="detailed" readOnly
        columns={columns} cards={[{id:'test',title:'Review a change',priority:'high'}]} />
    </>);
  `),
  });
  const panel = board.locator('main');
  await panel.locator('.nx-kanban-card').first().waitFor();
  for (const [width, across] of [
    [1252, 4],
    [902, 3],
    [722, 2],
    [460, 1],
    [320, 1],
    [252, 1],
  ]) {
    const result = await panel.evaluate((host, w) => {
      host.style.width = w + 'px';
      const lanes = Array.from(host.querySelectorAll('.nx-kanban-lane'));
      const alert = host.querySelector('[role="alert"]');
      const text = alert.querySelector('.nx-alert-content').getBoundingClientRect();
      const button = alert.querySelector('.nx-alert-actions').getBoundingClientRect();
      const action = alert.querySelector('.nx-alert-actions button');
      return {
        across: lanes.filter((l) => l.offsetTop === lanes[0].offsetTop).length,
        fits:
          lanes.every((l) => l.getBoundingClientRect().right <= host.getBoundingClientRect().right + 1) &&
          alert.scrollWidth <= alert.clientWidth + 1 &&
          action.scrollWidth <= action.clientWidth + 1 &&
          action.getBoundingClientRect().width <= button.width + 1,
        below: button.top >= text.bottom,
      };
    }, width);
    assert.deepEqual(result, { across, fits: true, below: width <= 320 }, 'Panel ' + width);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
