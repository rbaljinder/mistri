import { chromium } from 'playwright';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const data = mkdtempSync(join(tmpdir(), 'relay-live-'));
const b = await chromium.launch();
const server = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'server.ts'), data], {
  env: { ...process.env, PORT: '0' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
let host;
async function signin(name) {
  const p = await b.newPage();
  p.setDefaultTimeout(15000);
  p.on('pageerror', (e) => console.log('error', String(e).slice(0, 180)));

  const r = await p.request.post(host + '/api/mistri/api/auth/sign-up/email', {
    headers: { origin: host },
    data: { name, email: 'person' + Date.now() + '@relay.example.test', password: randomUUID() + '!R7' },
  });
  assert.equal(r.status(), 200);
  await p.goto(host);
  await p.locator('.rl-title').first().waitFor();
  return p;
}
try {
  host = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Startup timed out')), 90000);
    server.once('exit', () => {
      clearTimeout(timeout);
      reject(Error('Server stopped'));
    });
    server.stdout.on('data', (data) => {
      const url = String(data).match(/Relay ready at (http:\/\/127\.0\.0\.1:\d+)/);
      if (url) {
        clearTimeout(timeout);
        resolve(url[1]);
      }
    });
  });
  const p = await signin('Maya Chen'),
    q = await signin('Theo Park');
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  for (const page of [p, q]) await page.locator('.rl-title').first().click();
  await button(p, 'Edit').click();
  await p.getByLabel('Task title', { exact: false }).fill('Check summary ' + Date.now());
  await q.locator('.mw-presence [data-editing=true]').first().waitFor();
  console.log('presence');
  const note = 'Check with @Maya Chen ' + Date.now();
  await q.locator('.mw-discussion textarea').fill(note);
  await button(q, 'Send comment').click();
  await q.getByText(note).waitFor();
  console.log('note');
  await button(q, 'Edit').click();
  await q.getByLabel('Description').fill('Simultaneous edit ' + Date.now());
  await button(q, 'Continue').click();
  await button(q, 'Save changes').click();
  await p.getByText('This record changed while you were editing.').waitFor();
  console.log('stale');
  await button(p, 'Reapply my edits').click();
  await button(p, 'Continue').click();
  await button(p, 'Save changes').click();
  await p.locator('.rl-inspect h2').waitFor();
  await p.locator('.rl-inspect p').filter({ hasText: 'Simultaneous edit' }).waitFor();
  console.log('reapplied');
  await button(p, 'Close panel').click();
  await button(p, 'Grid').click();
  const cell = p.locator('[role=gridcell]').nth(5);
  await cell.dblclick();
  const points = '17';
  await cell.locator('input').fill(points);
  await p.keyboard.press('Enter');
  await p.getByText(/^1 cells? updated/).waitFor();
  await button(q, 'Close panel').click();
  await q.locator('.rl-estimate').first().filter({ hasText: points }).waitFor();
  console.log('grid');
  await button(q, 'List').click();
  await q.locator('tbody tr').first().getByRole('checkbox').click();
  await q.getByRole('button', { name: /Plan handoff/ }).click();
  await button(q, 'Approve step 1').click();
  await q.getByText('1 of 1 applied').waitFor();
  console.log('plan');
  // A competing writer changes the second row between selection and paste. Reject the entire batch.
  const db = new DatabaseSync(join(data, 'relay.db'));
  try {
    await p.reload();
    await cell.waitFor();
    await cell.click();

    db.exec('UPDATE task SET revision=revision+1 WHERE id=122');
    await cell.evaluate((el) => {
      const clipboardData = new globalThis.DataTransfer();
      clipboardData.setData('text/plain', '31\n32');
      el.dispatchEvent(new globalThis.ClipboardEvent('paste', { bubbles: true, clipboardData }));
    });
    await p.getByText(/task changed/i).waitFor();
    assert.equal(db.prepare('select points from task where id=121').get().points, 17);
    assert.equal(db.prepare('select count(*) as n from note where body like ?').get('Updated points%').n, 1);
    console.log('Stale batch rolled back');
  } finally {
    db.close();
  }
} finally {
  await b.close();
  if (server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit');
    server.kill();
    await closed;
  }
  rmSync(data, { recursive: true, force: true });
}
