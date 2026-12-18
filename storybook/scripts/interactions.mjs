/** A few complete user journeys through the reusable component stories. */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const origin = process.env.STORYBOOK_URL || 'http://localhost:6006';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const story = async (id) => {
    await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=look:parlor;mode:dark`);
  };

  await story('navigation-app-menus--top-bar');
  const directory = page.getByRole('button', { name: 'Directory', exact: true });
  await directory.focus();
  await page.keyboard.press('ArrowDown');
  await page.getByRole('menuitem', { name: 'People', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert(await directory.evaluate((node) => node === document.activeElement), 'Top menu returns keyboard focus');

  await page.setViewportSize({ width: 390, height: 844 });
  // The story's play function opens the folded menu, as its capture shows it.
  await story('navigation-app-menus--folded-menu');
  await page.getByRole('menuitem', { name: 'Directory', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Organization', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Teams', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  console.log('PASS nested navigation and keyboard focus');

  await story('forms-controls--in-dialog');
  const edit = page.getByRole('button', { name: 'Edit teammate', exact: true });
  // The story's play function opens the dialog, as its capture shows it.
  await page.getByRole('dialog', { name: 'Edit teammate', exact: true }).waitFor();
  // One field column: every control shares a left edge and a width, and the footer's buttons stand apart.
  const geometry = await page.getByRole('dialog', { name: 'Edit teammate', exact: true }).evaluate((dialog) => ({
    controls: ['#person-name', '[data-slot="select-trigger"]', '[data-slot="date-field"]', '.picker', '#note'].map((selector) => {
      const box = dialog.querySelector(selector).getBoundingClientRect();
      return { selector, left: box.left, width: box.width };
    }),
    // Side by side, or stacked where a phone-width dialog puts the primary on top: the clear space between the two boxes.
    gap: (([a, b]) => Math.max(b.left - a.right, a.left - b.right, b.top - a.bottom, a.top - b.bottom))(
      [...dialog.querySelectorAll('.confirm-actions button')].map((button) => button.getBoundingClientRect()),
    ),
  }));
  for (const control of geometry.controls) {
    assert(Math.abs(control.left - geometry.controls[0].left) <= 1, `${control.selector} shares the column's left edge`);
    assert(Math.abs(control.width - geometry.controls[0].width) <= 1, `${control.selector} shares the column's width`);
  }
  assert(geometry.gap > 0, 'Dialog buttons have a gap');
  await page.getByRole('button', { name: 'Team Design', exact: true }).click();
  await page.getByRole('option', { name: /Engineering/ }).click();
  await page.getByRole('button', { name: 'Team Engineering', exact: true }).waitFor();
  await page.getByLabel('Manager', { exact: true }).fill('Maya');
  await page.getByRole('option', { name: 'Maya Chen' }).click();
  await page.getByRole('button', { name: 'Choose date', exact: true }).click();
  await page.keyboard.press('Escape');
  assert.equal(
    await page.getByRole('dialog', { name: 'Edit teammate', exact: true }).count(),
    1,
    'Calendar Escape preserves enclosing dialog',
  );
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert(await edit.evaluate((node) => node === document.activeElement), 'Dialog returns focus');
  console.log('PASS nested dropdown, picker, calendar and dialog');

  await story('lists-work-collections--split-inbox');
  const task = page.getByRole('row', { name: 'Prepare the onboarding plan', exact: true });
  await task.click();
  await page.getByRole('dialog', { name: 'Details', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Prepare the onboarding plan', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: 'Details', exact: true }).waitFor({ state: 'hidden' });
  assert(await task.evaluate((node) => node === document.activeElement), 'Closing phone details returns focus to the selected task');
  await story('layouts-content--mobile-record-cards');
  await page.locator('.record-summaries').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.record-summary').count(), 3, 'Phone record cards render all fixture rows');
  assert.equal(await page.locator('.result-table').isVisible(), false, 'Phone cards replace the table');
  console.log('PASS mobile record cards and split-detail selection, Escape and focus return');

  await story('forms-complete-form--guided-request');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const name = page.getByRole('textbox', { name: 'Your name (required)', exact: true });
  await page.locator('[aria-invalid="true"]').first().waitFor();
  assert(await name.evaluate((node) => node === document.activeElement), 'Invalid step focuses the field');
  await name.fill('Maya Chen');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: 'Laptop', exact: true }).check();
  await page.getByRole('textbox', { name: 'Needed by (required)', exact: true }).fill('2026-10-02');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  assert.equal(await name.inputValue(), 'Maya Chen', 'Back preserves the draft');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  assert(await page.getByRole('radio', { name: 'Laptop', exact: true }).isChecked(), 'Choice survives previous step');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('textbox', { name: 'Additional details', exact: true }).fill('For the new teammate.');
  await page.getByRole('button', { name: 'Send request', exact: true }).click();
  await page.getByText('REQ-2041', { exact: true }).waitFor();
  console.log('PASS required fields, step navigation, draft retention and receipt');

  // The story's play function fills and sends the form; the refusal is what it leaves.
  await story('forms-complete-form--server-refusal');
  await page.getByText('Equipment requests are temporarily unavailable. Your entries are still here.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('textbox', { name: 'Your name (required)', exact: true }).inputValue(), 'Maya Chen');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await story('forms-command-fields--validation');
  await page.getByText('Enter a complete work email address.', { exact: true }).waitFor();
  const feedback = await page
    .locator('.command-field')
    .first()
    .evaluate((field) => {
      const label = field.querySelector('label').getBoundingClientRect();
      const input = field.querySelector('input').getBoundingClientRect();
      const error = field.querySelector('[data-slot="field-error"]').getBoundingClientRect();
      return { labelLeft: label.left, inputLeft: input.left, errorLeft: error.left, inputBottom: input.bottom, errorTop: error.top };
    });
  assert.equal(feedback.labelLeft, feedback.inputLeft, 'Error does not create a second field column');
  assert.equal(feedback.errorLeft, feedback.inputLeft, 'Error aligns with input');
  assert(feedback.errorTop >= feedback.inputBottom, 'Error follows its input');
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS server refusal preserves the draft and validation layout stays aligned');

  await page.setViewportSize({ width: 390, height: 844 });
  for (const look of ['lumen', 'mono', 'parlor']) {
    for (const mode of ['light', 'dark']) {
      await page.goto(
        `${origin}/iframe.html?id=records-related-collections--table-and-phone-records&viewMode=story&globals=look:${look};mode:${mode}`,
      );
      const records = page.getByRole('button', { name: 'Records', exact: true });
      const table = page.getByRole('button', { name: 'Table', exact: true });
      await page.locator('.record-summaries').waitFor({ state: 'visible' });
      const colors = async (control) =>
        control.evaluate((node) => {
          const style = getComputedStyle(node);
          return [style.color, style.backgroundColor, style.borderColor];
        });
      assert.notDeepEqual(await colors(records), await colors(table), `${look}/${mode}: selected presentation is visible`);
      await records.hover();
      assert.notDeepEqual(await colors(records), await colors(table), `${look}/${mode}: selection survives hover`);
      const title = page.locator('.record-summary-title').first();
      await title.focus();
      const focus = await title.evaluate((node) => ({
        title: getComputedStyle(node).outlineStyle,
        container: getComputedStyle(node.parentElement).outlineStyle,
      }));
      assert.notEqual(focus.title, 'none', 'Record opening action has a keyboard focus ring');
      assert.equal(focus.container, 'none', 'Record opening action has only one focus ring');
      await table.click();
      await page.locator('.result-table').waitFor({ state: 'visible' });
      assert.equal(await page.locator('.record-summaries').isVisible(), false);
      await records.click();
      await page.locator('.record-summaries').waitFor({ state: 'visible' });
      assert.equal(await page.locator('.result-table').isVisible(), false);
    }
  }
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS related record presentation, selected states and one keyboard focus ring in all three looks and both modes');

  await page.setViewportSize({ width: 320, height: 740 });
  await story('compact-controls--invoice-notifications');
  const select = page.locator('[data-slot="select-trigger"]');
  await select.click();
  await page.getByRole('option', { name: /Einzelabrechnungen/ }).click();
  assert.match(await select.innerText(), /Einzelabrechnungen/);
  const inspect = page.getByRole('button', { name: /überprüfen/ });
  await inspect.click();
  const modal = page.locator('[data-slot="dialog-content"]');
  await modal.waitFor();
  assert(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth), 'Long heading fits the dialog');
  const help = page.getByRole('button', { name: 'Versandhilfe' });
  await help.click();
  const popup = page.locator('[data-slot="popover-content"]');
  await popup.waitFor();
  assert(await modal.locator('[data-slot="dialog-close"]').isVisible(), 'Nested Close leaves the outer close button in place');
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'hidden' });
  assert(await help.evaluate((node) => node === document.activeElement), 'Escape returns to the popover trigger');
  await page.keyboard.press('Escape');
  await modal.waitFor({ state: 'hidden' });
  assert(await inspect.evaluate((node) => node === document.activeElement), 'The second Escape returns to the dialog trigger');

  await story('compact-controls--invoice-pages');
  const next = page.getByRole('button', { name: 'Nächste Seite' });
  await next.click();
  await page.getByText('3–3 von 3 Rechnungen').waitFor();
  assert(await next.isDisabled(), 'Last page disables the next action');
  const footer = page.locator('.nx-table-footer');
  assert(await footer.evaluate((node) => node.scrollWidth <= node.clientWidth), 'Translated paging controls fit the card');
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS compact controls, nested Escape and translated pagination');

  await story('receivables--overview');
  const balances = page.getByRole('group', { name: 'June balances' });
  await balances.waitFor();
  assert.equal(await balances.locator('[data-slot="stat-card"]').count(), 4);
  const trend = balances.locator('.nx-sparkline svg').first();
  const sixMonths = await trend.getAttribute('aria-label');
  await page.getByText('3 months', { exact: true }).click();
  await page.getByText('$135,100 · Apr–Jun', { exact: true }).waitFor();
  assert.notEqual(await trend.getAttribute('aria-label'), sixMonths, 'Changing the period updates the trend');
  const upcoming = page.getByRole('button', { name: 'View upcoming invoices' });
  await upcoming.press('Enter');
  const payments = page.getByRole('list', { name: 'Next payments' });
  await payments.waitFor();
  assert(await payments.evaluate((node) => node === document.activeElement));
  assert.equal(await payments.getByRole('listitem').count(), 3);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await upcoming.waitFor();
  assert(await page.getByRole('heading', { name: 'Overdue', exact: true }).evaluate((node) => node === document.activeElement));
  await story('receivables--filtered-list');
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  const invoices = page.getByRole('list', { name: 'Open invoices' });
  await invoices.waitFor();
  assert(await invoices.evaluate((node) => node === document.activeElement && node.scrollWidth <= node.clientWidth));
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS dashboard period, empty-state actions and keyboard focus');

  await page.setViewportSize({ width: 1280, height: 800 });
  await story('receivables--workspace');
  const haven = page.getByRole('button', { name: 'Haven Supply' });
  await haven.press('Enter');
  const invoice = page.getByRole('dialog', { name: 'INV-1043' });
  await invoice.getByText('$2,640', { exact: true }).waitFor();
  await invoice.getByText('Product photography').waitFor();
  await page.keyboard.press('Escape');
  await invoice.waitFor({ state: 'hidden' });
  assert(await haven.evaluate((node) => node === document.activeElement), 'The drawer returns focus to its invoice');
  // Ledger has a dark sidebar on a light page. Keep the navigation colors paired in the mobile portal too.
  const checkSidebar = async () => {
    const colors = await page.locator('.nx-sidebar').evaluate((sidebar) => {
      const probe = document.createElement('span');
      sidebar.append(probe);
      const token = (name) => {
        probe.style.color = `var(--nav-${name})`;
        return getComputedStyle(probe).color;
      };
      const ink = (selector) => getComputedStyle(sidebar.querySelector(selector)).color;
      const surface = sidebar.closest('.nx-shell-drawer-content') ?? sidebar;
      const actual = [
        getComputedStyle(surface).backgroundColor,
        ink('.nx-sidebar-item:not([data-active])'),
        ink('.nx-sidebar-user-name'),
        ink('.nx-sidebar-user-sub'),
      ];
      const expected = [token('ground'), token('muted'), token('ink'), token('muted')];
      probe.remove();
      return { actual, expected };
    });
    assert.deepEqual(colors.actual, colors.expected, 'Sidebar and profile use their own palette');
  };
  await page.goto(`${origin}/iframe.html?id=receivables--workspace&viewMode=story&globals=look:ledger;mode:light`);
  await checkSidebar();
  await page.setViewportSize({ width: 320, height: 740 });
  await page.getByRole('button', { name: 'Open navigation menu' }).click();
  await checkSidebar();
  await page.getByRole('button', { name: /^Invoices/ }).click();
  await page.getByText('Overdue', { exact: true }).click();
  await page.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await invoices.waitFor();
  assert(await invoices.evaluate((node) => node === document.activeElement && node.scrollWidth <= node.clientWidth));
  await page.getByRole('button', { name: 'Atlas Print' }).click();
  const mobileInvoice = page.getByRole('dialog', { name: 'INV-1044' });
  await mobileInvoice.getByText('$1,200', { exact: true }).waitFor();
  // The drawer's outer box includes a six-rem extension for swiping. The body is the scrolling content.
  const sheetBody = mobileInvoice.locator('[data-slot="sheet-body"]');
  assert(await sheetBody.evaluate((node) => node.scrollWidth <= node.clientWidth), 'Invoice fits its mobile drawer');
  const dismiss = mobileInvoice.getByRole('button', { name: 'Close' });
  await dismiss.click({ trial: true }); // Measure once the drawer has finished sliding into place.
  const target = await dismiss.boundingBox();
  assert(target && target.width >= 44 && target.height >= 44 && target.x + target.width <= 320, 'Mobile dismiss target fits');
  await dismiss.click();
  await mobileInvoice.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS workspace invoice details, focus return, mobile navigation and filters');

  await page.setViewportSize({ width: 1280, height: 900 });
  await story('receivables--workspace');
  await page.getByRole('button', { name: 'Compare with invoices' }).click();
  const comparison = page.getByRole('img', { name: 'Payments and billings by month' });
  await comparison.press('End');
  const tip = page.locator('.nx-chart-tooltip');
  assert.match(await tip.innerText(), /53,400/);
  await page.getByRole('button', { name: 'Invoiced', exact: true }).click();
  await comparison.press('End');
  assert.doesNotMatch(await tip.innerText(), /53,400/);
  await comparison.press('Escape');
  await tip.waitFor({ state: 'hidden' });

  for (const [app, record, action] of [
    ['crm', 'Northline Studio', 'Mark as won'],
    ['inventory', 'Linen notebooks', 'Receive shipment'],
    ['operations', 'Loading bay sensor', 'Resolve order'],
  ]) {
    await story('applications--' + app);
    const search = page.getByRole('textbox', { name: 'Search records' });
    await search.fill('not in the list');
    await page.getByRole('button', { name: 'Show all records' }).click();
    await search.fill(record);
    const list = page.getByRole('list', { name: 'Records' });
    assert.equal(await list.getByRole('listitem').count(), 1);
    const totals = page.getByRole('group', { name: 'Workspace totals' });
    const before = await totals.innerText();
    await list.getByRole('button', { name: record }).press('Enter');
    const detail = page.getByRole('dialog');
    await detail.getByRole('button', { name: action }).click();
    await detail.getByRole('button', { name: 'Reopen' }).waitFor();
    await detail.getByRole('button', { name: 'Done' }).click();
    await detail.waitFor({ state: 'hidden' });
    assert.notEqual(await totals.innerText(), before);
    await page.getByRole('button', { name: 'Undo' }).click();
    assert.equal(await totals.innerText(), before);
    await page.getByRole('img', { name: / by / }).press('Home');
    await tip.locator('.nx-chart-tooltip-total').waitFor();
  }
  console.log('PASS comparing income, searching, updating and undoing changes across the application templates');

  await story('applications--appointments');
  const booking = page.getByRole('dialog');
  const eventTitle = 'Review agenda';
  await page.getByRole('button', { name: 'New event', exact: true }).click();
  await booking.getByRole('button', { name: 'Save record' }).click();
  await booking.getByText(/Enter a name/).waitFor();
  await booking.getByLabel('Name', { exact: true }).fill(eventTitle);
  await booking
    .locator('input[type=file]')
    .setInputFiles({ name: 'agenda.txt', mimeType: 'text/plain', buffer: Buffer.from('Prepare notes') });
  await booking.getByRole('button', { name: 'Save record' }).click();
  await booking.getByRole('button', { name: 'agenda.txt' }).waitFor();
  await booking.getByLabel('Write a comment').fill('Bring the launch brief');
  await booking.getByRole('button', { name: 'Comment', exact: true }).click();
  await booking.getByText('Bring the launch brief').waitFor();
  await booking.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('tab', { name: 'Day', exact: true }).click();
  const event = page.locator('.nx-calendar-span-event').filter({ hasText: eventTitle });
  await event.waitFor();
  const original = await event.getAttribute('aria-label');
  await event.press('Alt+ArrowDown');
  assert.notEqual(await event.getAttribute('aria-label'), original);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  assert.equal(await event.getAttribute('aria-label'), original);
  await page.getByText('Records', { exact: true }).first().click();
  const lookup = page.getByRole('textbox', { name: 'Search records' });
  await lookup.fill('agenda');
  await page.getByRole('button', { name: 'Save view' }).click();
  await page.getByRole('button', { name: 'Reset filters' }).click();
  await page.getByRole('button', { name: 'All records · agenda', exact: true }).click();
  assert.equal(await lookup.inputValue(), 'agenda');
  await page.getByRole('list', { name: 'Records' }).getByText(eventTitle).click();
  await booking.getByText('Bring the launch brief').waitFor();
  await booking.getByRole('button', { name: 'Edit', exact: true }).click();
  await booking.getByLabel('Name', { exact: true }).fill('Updated agenda');
  await booking.getByRole('button', { name: 'Save record' }).click();
  await booking.getByRole('heading', { name: 'Updated agenda' }).waitFor();
  await booking.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('list', { name: 'Records' }).getByText('Updated agenda').waitFor();
  console.log('PASS creating and rescheduling appointments, attachments, comments, saved views and edits');

  await story('applications--projects');
  const navTo = (name) => page.locator('nav.nx-sidebar-nav').getByRole('button', { name, exact: true }).click();
  const pressWorkspace = (name) => page.getByRole('button', { name, exact: true }).click();
  const panel = page.getByRole('dialog');
  await navTo('Table');
  const cells = page.locator('.nx-table-editable');
  await cells.first().press('ArrowRight');
  assert(await cells.nth(1).evaluate((el) => el === document.activeElement));
  await cells.nth(1).press('ArrowDown');
  assert(await cells.nth(3).evaluate((el) => el === document.activeElement));
  await cells.first().press('Enter');
  const ownerEdit = page.getByLabel('Edit Owner');
  await ownerEdit.fill('Hayden Mills');
  await ownerEdit.press('Enter');
  await page.getByText('Hayden Mills', { exact: true }).first().waitFor();
  await pressWorkspace('Undo');
  await page.getByText('Hayden Mills', { exact: true }).waitFor({ state: 'hidden' });
  await navTo('Board');
  await pressWorkspace('Swimlanes by owner');
  await page.locator('.nx-kanban-board').nth(2).waitFor();
  await navTo('Map');
  await pressWorkspace('North pier');
  await page.getByRole('list', { name: 'At this site' }).getByText('Confirm rollout dates').click();
  await panel.getByRole('tab', { name: 'Files' }).click();
  await panel.getByText('No documents yet').waitFor();
  await pressWorkspace('Edit');
  await panel.getByLabel('Name', { exact: true }).fill('Prepare rollout');
  await pressWorkspace('Review');
  await panel.getByText('Prepare rollout', { exact: true }).waitFor();
  await pressWorkspace('Cancel');
  await pressWorkspace('Keep draft');
  await panel.waitFor({ state: 'hidden' });
  await pressWorkspace('Resume draft');
  assert.equal(await panel.getByLabel('Name', { exact: true }).inputValue(), 'Prepare rollout');
  await pressWorkspace('Save record');
  await panel.getByRole('heading', { name: 'Prepare rollout' }).waitFor();
  await pressWorkspace('Done');
  await panel.waitFor({ state: 'hidden' });
  await pressWorkspace('Quick find');
  await panel.getByText('Prepare rollout', { exact: true }).click();
  await panel.getByRole('heading', { name: 'Prepare rollout' }).waitFor();
  await pressWorkspace('Done');
  await panel.waitFor({ state: 'hidden' });
  await navTo('Timeline');
  await page.locator('.nx-gantt-task-name').filter({ hasText: 'Prepare rollout' }).first().waitFor();
  console.log('PASS keyboard cells, swimlanes, site filter, record tabs, draft recovery and recent commands');

  await story('playground--compare');
  const first = page.frameLocator('iframe[title="First preview"]');
  const second = page.frameLocator('iframe[title="Second preview"]');
  const sampleTitle = 'Orders "Q2" & returns';
  await page.getByRole('textbox', { name: 'Title' }).fill(sampleTitle);
  await page.getByRole('button', { name: 'Chart Area' }).click();
  await page.getByRole('option', { name: 'Bar', exact: true }).click();
  await page.getByRole('radiogroup', { name: 'Second mode' }).getByRole('radio', { name: 'Dark' }).click();
  for (const pane of [first, second]) {
    await pane.getByRole('heading', { name: sampleTitle }).waitFor();
    await pane.locator('.nx-chart-bar-group').first().waitFor();
  }
  await page.getByRole('button', { name: 'First theme Workshop' }).click();
  await page.getByRole('option', { name: 'Ledger', exact: true }).click();
  await first.locator('html[data-theme="light"][data-theme-style="ledger"]').waitFor();
  await first.getByRole('heading', { name: sampleTitle }).waitFor();
  await second.locator('html[data-theme="dark"]').waitFor();
  const source = page.locator('#storybook-root pre code');
  assert((await source.innerText()).includes(JSON.stringify(sampleTitle)));
  assert.match(await source.innerText(), /<BarChart/);
  await page.getByRole('button', { name: 'State Ready' }).click();
  await page.getByRole('option', { name: 'Loading' }).click();
  await first.getByRole('status', { name: 'Loading orders' }).waitFor();
  assert.match(await source.innerText(), /<Skeleton/);
  await page.getByRole('button', { name: 'State Loading' }).click();
  await page.getByRole('option', { name: 'Empty' }).click();
  await second.getByRole('heading', { name: 'No orders' }).waitFor();
  assert.match(await source.innerText(), /<EmptyState/);
  await page.getByRole('button', { name: 'Reset' }).click();
  await first.getByRole('img', { name: 'Monthly orders' }).waitFor();
  await first.locator('html[data-theme-style="workshop"]').waitFor();
  await page.setViewportSize({ width: 320, height: 820 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The playground fits on phones');
  assert.deepEqual(errors, [], 'No uncaught browser errors');
  console.log('PASS isolated light and dark themes, live chart settings, code and feedback states');

  // The journeys above are written by hand and so name only the stories someone thought to name; a story added since ran
  // in no script. Every story in Storybook's own index is opened here, so a new one is covered the day it lands: it must
  // paint into the root with no uncaught error and no error screen, and its play function (which runs on load) must pass.
  const index = await (await fetch(`${origin}/index.json`)).json();
  const stories = Object.values(index.entries).filter((entry) => entry.type === 'story');
  assert(stories.length > 0, 'Storybook index lists stories');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const broken = [];
  for (const { id } of stories) {
    errors.length = 0;
    await page.goto(`${origin}/iframe.html?id=${id}&viewMode=story&globals=look:lumen;mode:light`);
    await page.waitForFunction(
      () =>
        (document.body.classList.contains('sb-show-main') && document.querySelector('#storybook-root')?.children.length) ||
        document.querySelector('.sb-errordisplay')?.checkVisibility(),
    );
    // Fixture reads and play functions settle after the first paint.
    await page.waitForTimeout(400);
    const failure = await page.evaluate(() => {
      const display = document.querySelector('.sb-errordisplay');
      return display?.checkVisibility() ? (display.textContent ?? '').trim().slice(0, 300) : '';
    });
    if (failure || errors.length) broken.push(`${id}: ${failure || errors.join('; ')}`);
  }
  assert.deepEqual(broken, [], 'Every story renders without an error');
  console.log(`PASS all ${stories.length} stories in the index render`);
} finally {
  await browser.close();
}
