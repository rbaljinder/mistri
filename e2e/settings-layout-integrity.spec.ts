/**
 * Built-in enterprise settings rooms, command palette, and import modal stay free of horizontal document overflow,
 * clipped action buttons, and overflowing copy fields at desktop (1280px) and phone (390px) widths in both light and
 * dark themes.
 */
import { type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from '@playwright/test';
import { expect, test as base } from './support/harness';
import { fixture } from './support/fixture';
import { withFreePort } from './support/freePort';
import { spawn } from './support/spawned';
import {
  auditLog,
  dashboard,
  domainsForm,
  exportForm,
  knowledgeForm,
  ssoForm,
  usageForm,
  webhooksForm,
} from '../packages/mistri/schema/app.mjs';

let directory = '';
let origin = '';
let child: ChildProcess | undefined;

const test = base.extend<object, { started: void }>({
  started: fixture(
    async () => {
      directory = mkdtempSync(join(tmpdir(), 'mistri-settings-layout-'));
      const db = join(directory, 'ops.db');
      const source = new DatabaseSync(db);
      try {
        source.exec(`
          CREATE TABLE customer (
            id INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            segment TEXT NOT NULL
          );
          INSERT INTO customer (name, email, segment) VALUES
            ('Acme Robotics', 'ops@acmerobotics.io', 'Enterprise'),
            ('Nordic Logistics AB', 'it@nordiclogistics.se', 'Enterprise'),
            ('Beacon Health', 'security@beaconhealth.org', 'Mid-Market');
        `);
      } finally {
        source.close();
      }
      const config = join(directory, 'connections.json');
      writeFileSync(config, JSON.stringify({ connections: [{ name: 'ops', url: db }] }));
      const appDirectory = join(directory, 'app');
      mkdirSync(appDirectory);
      writeFileSync(
        join(appDirectory, 'app.json'),
        JSON.stringify({
          id: 'settings-layout',
          name: 'Settings Layout',
          connection: 'ops',
          resources: {
            customer: { access: 'write', import: true },
          },
          views: {
            customers: { kind: 'list', from: 'customer', label: 'Customers', show: ['name', 'email', 'segment'] },
            sso: dashboard('SSO & SCIM', [ssoForm('Single Sign-On & SCIM Provisioning')]),
            audit: dashboard('Audit Log', [auditLog('Security & Activity Audit Log')]),
            usage: dashboard('Usage & Quotas', [usageForm('Plan Usage, Quotas & AI Budget')]),
            webhooks: dashboard('Webhooks & Domains', [webhooksForm('Outbound Webhooks'), domainsForm('Custom Domains')]),
            'data-export': dashboard('Data Export', [exportForm('Tenant Data Portability & GDPR Export')]),
            knowledge: dashboard('Knowledge Base', [knowledgeForm('Assistant Knowledge Base')]),
          },
          home: 'customers',
          nav: ['customers', 'sso', 'audit', 'usage', 'webhooks', 'data-export', 'knowledge'],
        }),
      );
      await withFreePort(async (port) => {
        origin = `http://127.0.0.1:${port}`;
        const started = spawn(
          process.execPath,
          ['--import', 'tsx', 'packages/mistri/src/server/index.ts', '--config', config, '--app', appDirectory, '--port', String(port)],
          {
            cwd: resolve('.'),
            env: { ...process.env, DATABASE_URL: '', XDG_CONFIG_HOME: join(directory, 'xdg'), MISTRI_OPEN: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        child = started;
        let log = '';
        started.stdout!.on('data', (chunk) => {
          log += String(chunk);
        });
        started.stderr!.on('data', (chunk) => {
          log += String(chunk);
        });
        await new Promise<void>((done, fail) => {
          const timer = setTimeout(() => fail(new Error(`The fixture did not start: ${log}`)), 20_000);
          const ready = () => {
            if (log.includes('Listening on ')) {
              clearTimeout(timer);
              done();
            }
          };
          started.stdout!.on('data', ready);
          started.once('exit', () => {
            clearTimeout(timer);
            fail(new Error(`The fixture exited: ${log}`));
          });
        });
      });
    },
    async () => {
      child?.kill();
      rmSync(directory, { recursive: true, force: true });
    },
  ),
});

async function mockEnterpriseEndpoints(page: Page) {
  await page.route('**/api/tenant/sso**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'nordic-logistics',
        sp: {
          acsUrl: 'https://ops.northstar.example/api/auth/sso/saml2/callback/nordic-logistics',
          entityId: 'https://ops.northstar.example/sso/nordic-logistics',
          callbackUrl: 'https://ops.northstar.example/api/auth/sso/callback/nordic-logistics',
        },
        provider: {
          kind: 'oidc',
          displayName: 'Okta Workforce',
          enabled: true,
          domains: ['nordiclogistics.se', 'nordiclogistics.eu'],
          issuer: 'https://nordic.okta.com/oauth2/default',
          clientId: '0oa9k4m2p1q8r7s6t5u4',
          hasClientSecret: true,
          discoveryUrl: 'https://nordic.okta.com/oauth2/default/.well-known/openid-configuration',
        },
        scim: {
          enabled: true,
          endpointUrl: 'https://ops.northstar.example/api/scim/v2/nordic-logistics',
          hasToken: true,
          tokenPrefix: 'mstri_scim_91c4e2',
          rotatedAt: '2026-12-08T11:20:00.000Z',
          domains: ['nordiclogistics.se'],
        },
      }),
    }),
  );

  await page.route('**/api/tenant/audit-log**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'nordic-logistics',
        nextCursor: 'cur_20261212_05',
        entries: [
          {
            id: 'aud_01',
            at: '2026-12-12T08:42:10.000Z',
            kind: 'admin',
            actor: 'maya@northstar.ops',
            roles: ['owner'],
            resource: 'tenant_export',
            action: 'export_archive',
            summary: 'Downloaded HMAC-signed GDPR archive (4 tables, 14,820 rows)',
            count: 14820,
          },
          {
            id: 'aud_02',
            at: '2026-12-12T08:15:04.000Z',
            kind: 'command',
            actor: 'alex@northstar.ops',
            roles: ['editor'],
            resource: 'deal',
            record: 'deal_204',
            action: 'approve_discount',
            summary: 'Approved 12% multi-year volume discount on Acme Robotics Fleet Expansion',
          },
        ],
      }),
    }),
  );

  await page.route('**/api/tenant/usage**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        tenantId: 'nordic-logistics',
        plan: { id: 'enterprise', name: 'Enterprise Annual', status: 'active' },
        quotas: {
          requests: { used: 412800, limit: 1000000, windowMs: 86_400_000, resetAt: '2026-12-13T00:00:00.000Z' },
          uploads: { usedBytes: 3420 * 1024 * 1024, limitBytes: 10240 * 1024 * 1024, count: 1842 },
        },
        aiBudget: { spentUsdToday: 18.45, limitUsdPerDay: 50.0, percentUsed: 36.9, exceeded: false },
        meters: [
          { id: 'seats', label: 'Active member seats', used: 42, limit: 50, unit: 'seats' },
          { id: 'webhooks', label: 'Webhook deliveries (30d)', used: 18920, limit: 100000, unit: 'events' },
        ],
        billingPortalUrl: 'https://billing.stripe.com/p/session/test_northstar_enterprise',
        observedAt: '2026-12-12T09:10:00.000Z',
      }),
    }),
  );

  await page.route('**/api/tenant/webhooks**', (route) => {
    if (route.request().url().includes('/deliveries')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          deliveries: [
            {
              id: 'del_1',
              endpointId: 'wh_1',
              tenantId: 'nordic-logistics',
              event: 'deal.stage_changed',
              status: 'delivered',
              httpStatus: 200,
              error: null,
              attempt: 1,
              createdAt: '2026-12-12T08:55:00.000Z',
            },
          ],
        }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        endpoints: [
          {
            id: 'wh_1',
            tenantId: 'nordic-logistics',
            url: 'https://hooks.nordiclogistics.se/mistri/events',
            description: 'ERP order sync',
            events: ['deal.stage_changed', 'ticket.created', 'customer.updated'],
            active: true,
            secretPrefix: 'whsec_7f2b91',
            hasPreviousSecret: false,
            createdAt: '2026-11-01T10:00:00.000Z',
            updatedAt: '2026-12-10T14:20:00.000Z',
          },
        ],
      }),
    });
  });

  await page.route('**/api/tenant/custom-domains**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        domains: [
          {
            domain: 'ops.nordiclogistics.se',
            tenantId: 'nordic-logistics',
            status: 'verified',
            expectedHost: '_mistri-verify.ops.nordiclogistics.se',
            expectedValue: 'mistri-verify=9c4e71a2b8f0d3e5',
            createdAt: '2026-11-02T09:00:00.000Z',
            verifiedAt: '2026-11-02T09:14:00.000Z',
          },
        ],
      }),
    }),
  );

  await page.route('**/api/tenant/export**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        app: 'Northstar Ops',
        tenantId: 'nordic-logistics',
        signed: true,
        keyId: 'export-ed25519-2026',
        totalRows: 14820,
        tables: [
          { name: 'customer', tenantColumn: 'org_id', rowCount: 1240 },
          { name: 'deal', tenantColumn: 'org_id', rowCount: 3180 },
          { name: 'ticket', tenantColumn: 'org_id', rowCount: 8920 },
        ],
      }),
    }),
  );

  await page.route('**/api/assistant/knowledge**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        appId: 'settings-layout',
        tenantId: '',
        documents: [
          {
            id: 'kdoc_sla_2026',
            title: 'Enterprise Incident Escalation SOP',
            filename: 'incident-escalation-sop.md',
            mimeType: 'text/markdown',
            preview: 'Severity-1 incidents trigger immediate on-call rotation.',
            contentBytes: 18420,
            sha256: '7c4e9b21f0a38d1c5a6b7e8f9012a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0',
            createdBy: 'maya@northstar.ops',
            createdAt: '2026-12-10T14:22:00.000Z',
            updatedAt: '2026-12-11T19:05:00.000Z',
          },
        ],
        quota: {
          count: 1,
          maxCount: 100,
          totalBytes: 18420,
          maxBytes: 10 * 1024 * 1024,
          maxDocBytes: 256 * 1024,
          maxUploadBytes: 1024 * 1024,
        },
      }),
    }),
  );
}

async function assertLayoutIntegrity(page: Page, label: string, checkTableWrap = false) {
  const report = await page.evaluate((inspectTable) => {
    const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    const clippedButtons: string[] = [];
    for (const btn of Array.from(document.querySelectorAll('.integrations-form-card button'))) {
      if (!inspectTable && btn.closest('.integrations-form-table-wrap')) continue;
      const rect = btn.getBoundingClientRect();
      const card = btn.closest('.integrations-form-card');
      if (!card || rect.width === 0 || rect.height === 0) continue;
      const cardRect = card.getBoundingClientRect();
      if (rect.right > cardRect.right + 2 || rect.left < cardRect.left - 2) {
        clippedButtons.push(`${btn.textContent?.trim() ?? 'button'} (${Math.round(rect.right - cardRect.right)}px)`);
      }
    }
    const clippedCodeFields: string[] = [];
    for (const field of Array.from(document.querySelectorAll('.integrations-form-code-field'))) {
      const rect = field.getBoundingClientRect();
      const card = field.closest('.integrations-form-card');
      if (!card || rect.width === 0) continue;
      const cardRect = card.getBoundingClientRect();
      if (rect.right > cardRect.right + 2) {
        clippedCodeFields.push(`code-field (+${Math.round(rect.right - cardRect.right)}px)`);
      }
    }
    const tableOverflows: number[] = [];
    if (inspectTable) {
      for (const wrap of Array.from(document.querySelectorAll('.integrations-form-table-wrap'))) {
        const diff = wrap.scrollWidth - wrap.clientWidth;
        if (diff > 2) tableOverflows.push(diff);
      }
    }
    return { docOverflow, clippedButtons, clippedCodeFields, tableOverflows };
  }, checkTableWrap);

  expect(report.docOverflow, `${label}: document horizontal overflow`).toBeLessThanOrEqual(1);
  expect(report.clippedButtons, `${label}: buttons clipped outside card`).toEqual([]);
  expect(report.clippedCodeFields, `${label}: code fields clipped outside card`).toEqual([]);
  if (checkTableWrap) {
    expect(report.tableOverflows, `${label}: desktop table wrapper overflow`).toEqual([]);
  }
}

const ROOMS = [
  { slug: 'sso', ready: 'Service provider details' },
  { slug: 'audit', ready: 'export_archive' },
  { slug: 'usage', ready: 'Enterprise Annual' },
  { slug: 'webhooks', ready: 'https://hooks.nordiclogistics.se/mistri/events' },
  { slug: 'data-export', ready: 'Verifiable tenant data export' },
  { slug: 'knowledge', ready: 'Enterprise Incident Escalation SOP' },
];

test('enterprise settings rooms have zero horizontal overflow and zero clipped controls at desktop and mobile widths', async ({ page }) => {
  await mockEnterpriseEndpoints(page);

  for (const room of ROOMS) {
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`${origin}/${room.slug}`);
    await expect(page.getByText(room.ready).first()).toBeVisible();
    await assertLayoutIntegrity(page, `${room.slug} (desktop, light)`, true);

    await page.emulateMedia({ colorScheme: 'dark' });
    await assertLayoutIntegrity(page, `${room.slug} (desktop, dark)`, true);

    await page.setViewportSize({ width: 390, height: 844 });
    // `appChrome.js` swaps the desktop sidebar shell to the mobile drawer via a `matchMedia` change listener,
    // which Chromium dispatches asynchronously on the next frame after `setViewportSize`.
    await expect(page.locator('body')).toHaveClass(/\bapp-mobile-nav\b/);
    await assertLayoutIntegrity(page, `${room.slug} (mobile, dark)`, false);

    await page.emulateMedia({ colorScheme: 'light' });
    await assertLayoutIntegrity(page, `${room.slug} (mobile, light)`, false);
  }
});

test('Cmd+K search palette and Import dialog stay within viewport bounds on desktop and mobile', async ({ page }) => {
  for (const viewport of [
    { name: 'desktop', width: 1280, height: 860 },
    { name: 'mobile', width: 390, height: 844 },
  ]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto(`${origin}/customers`);
    await expect(page.getByText('Acme Robotics').first()).toBeVisible();

    await page.keyboard.press('Control+k');
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    const search = dialog.getByRole('combobox', { name: 'Search', exact: true });
    await expect(search).toBeFocused();
    await page.keyboard.type('Acme');
    await expect(search).toHaveValue('Acme');
    await expect(dialog.getByText('Acme Robotics').first()).toBeVisible();
    const paletteBox = await dialog.boundingBox();
    expect(paletteBox, `palette box (${viewport.name})`).not.toBeNull();
    expect(paletteBox!.x).toBeGreaterThanOrEqual(-1);
    expect(paletteBox!.x + paletteBox!.width).toBeLessThanOrEqual(viewport.width + 1);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    const importButton = page.getByRole('button', { name: 'Import', exact: true });
    if (await importButton.isVisible()) {
      await importButton.click();
      const importDialog = page.getByRole('dialog');
      await expect(importDialog).toBeVisible();
      const importBox = await importDialog.boundingBox();
      expect(importBox, `import dialog box (${viewport.name})`).not.toBeNull();
      expect(importBox!.x + importBox!.width).toBeLessThanOrEqual(viewport.width + 1);
      await page.keyboard.press('Escape');
    }
  }
});

test('a zoomed Porcelain palette fits a narrow phone', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('mistri.visual-theme', 'porcelain'));
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(`${origin}/customers`);
  await expect(page.getByText('Acme Robotics').first()).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme-style', 'porcelain');
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
});
