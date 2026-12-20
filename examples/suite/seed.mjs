#!/usr/bin/env node
/** Seed a local SQLite database for the Northstar Collaborative Suite showcase (Docs + Sheets + Slides + Inbox). */
import { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

export function seedSuite(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS doc (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        parent_id INTEGER REFERENCES doc(id),
        status TEXT NOT NULL,
        owner TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS slide (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        position INTEGER NOT NULL,
        eyebrow TEXT NOT NULL,
        heading TEXT NOT NULL,
        layout TEXT NOT NULL,
        arr REAL,
        nrr REAL,
        gross_margin REAL,
        body TEXT NOT NULL,
        notes TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS thread (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        subject TEXT NOT NULL,
        sender TEXT NOT NULL,
        preview TEXT NOT NULL,
        unread BOOLEAN NOT NULL,
        sla TEXT NOT NULL,
        priority TEXT NOT NULL,
        status TEXT NOT NULL,
        owner TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS budget_line (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        department TEXT NOT NULL,
        category TEXT NOT NULL,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        q1_actual REAL NOT NULL,
        q2_forecast REAL NOT NULL,
        annual_budget REAL NOT NULL,
        notes TEXT NOT NULL
      );
      DELETE FROM doc;
      DELETE FROM slide;
      DELETE FROM thread;
      DELETE FROM budget_line;
    `);

    const insertDoc = db.prepare('INSERT INTO doc (id, title, parent_id, status, owner, updated_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insertDoc.run(
      1,
      'Q4 Product Strategy',
      null,
      'published',
      'Maya Lin',
      '2026-12-18',
      '<h1>Executive Summary</h1><p>Northstar Workspace unifies collaborative documents, live spreadsheets, executive decks, and triage queues on one database.</p><h2>Core Priorities</h2><p>Deliver sub-second real-time sync across Docs and Sheets while keeping every record governed by row-level access rules.</p><h2>Rollout Milestones</h2><p>Complete enterprise pilot migrations in January and open self-serve team workspaces in February.</p>',
    );
    insertDoc.run(
      2,
      'Architecture RFC: Sync Engine',
      1,
      'in_review',
      'Devon Patel',
      '2026-12-19',
      '<h1>Sync Engine Overview</h1><p>All collaborative edits persist through versioned transactions with live SSE fan-out.</p><h2>Conflict Handling</h2><p>Versioned concurrency tokens protect cell updates while rich-text drafts merge cleanly.</p><h2>Observability</h2><p>Track p95 write latency and reconnect rates per workspace.</p>',
    );
    insertDoc.run(
      3,
      'Design System Tokens',
      1,
      'published',
      'Sora Takahashi',
      '2026-12-17',
      '<h1>Visual Foundations</h1><p>Light-first editorial surfaces with 1px hairlines, tabular figures, and zero visual noise.</p><h2>Typography</h2><p>Pair crisp UI headings with balanced 68ch reading measures inside the document canvas.</p>',
    );
    insertDoc.run(
      4,
      'Customer Onboarding Playbook',
      null,
      'draft',
      'Elena Gomez',
      '2026-12-20',
      '<p>Standard enterprise rollout guide covering identity setup, workspace templates, and live executive review cadence for every new design partner.</p><h2>Kickoff Checklist</h2><ul><li>Import workspace templates and seed baseline KPI definitions from the customer warehouse.</li><li>Connect Okta or Azure AD SAML SSO and verify row-level role grants before inviting reviewers.</li><li>Pin the live Q4 Board Deck and Budget Sheet to the executive home rail.</li></ul><h2>First 30 Days</h2><p>Run weekly operating reviews directly inside the live Board Deck so leadership inspects live figures instead of static slide exports. Capture follow-up action items in the shared Triage Inbox with explicit SLA owners.</p><h2>Success Metrics</h2><p>Track time-to-first-workspace under 48 hours, weekly active editors above 75%, and zero manual CSV exports during month-end close.</p>',
    );

    const insertSlide = db.prepare(
      'INSERT INTO slide (position, eyebrow, heading, layout, arr, nrr, gross_margin, body, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertSlide.run(
      1,
      'Q4 BOARD REVIEW',
      'Northstar crossed $18.4M ARR with 128% net retention',
      'metrics',
      18400000,
      128,
      82,
      'Enterprise adoption accelerated across collaborative docs and live planning sheets.\nZero-downtime workspace migrations completed for 42 design partners.',
      'Open with strong net retention and highlight that all figures on this slide sync live from the workspace database.',
    );
    insertSlide.run(
      2,
      'PRODUCT VELOCITY',
      'One platform for Docs, Sheets, Slides, and Inbox',
      'split',
      18400000,
      128,
      82,
      'Teams replace four disconnected SaaS tools with one typed workspace.\nRow-level permissions and audit trails apply consistently across every surface.',
      'Walk through the unified rail shell and demonstrate switching from Docs to the Valuation Sheet without reloading.',
    );
    insertSlide.run(
      3,
      'Q1 OUTLOOK',
      'Expanding enterprise governance and AI synthesis',
      'standard',
      22100000,
      131,
      83,
      'Targeting $22.1M ARR in Q1 driven by multi-department expansion.\nLaunching scheduled executive briefings and automated inbox triage.',
      'Pause for board questions on hiring plan and enterprise security certifications.',
    );

    const insertThread = db.prepare(
      'INSERT INTO thread (subject, sender, preview, unread, sla, priority, status, owner, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertThread.run(
      'SSO SAML certificate rotation for EMEA workspace',
      'Claire Dubois (Helios Corp)',
      'Our IdP certificate renews Friday at 18:00 UTC — can we stage the new metadata?',
      1,
      '2h left',
      'urgent',
      'open',
      'Devon Patel',
      'Hi team, we are rotating our Okta SAML signing certificate this Friday at 18:00 UTC. Please confirm dual-certificate staging is enabled for our EMEA workspace so our analysts experience zero login interruption.',
    );
    insertThread.run(
      'Exporting Q4 financial model to board deck',
      'Marcus Vance (Redwood Bio)',
      'Love the live sheet formulas — can we pin three KPI cards onto slide 1?',
      1,
      '5h left',
      'high',
      'open',
      'Maya Lin',
      "We moved our quarterly model into the Sheet view and want the live ARR, NRR, and Gross Margin columns to populate our board deck automatically ahead of Thursday's board packet freeze.",
    );
    insertThread.run(
      'Role permissions for external legal reviewers',
      'Hannah Cho (Summit Capital)',
      'Need read-only access to the Architecture RFC folder with comments enabled.',
      0,
      '1d left',
      'normal',
      'waiting',
      'Elena Gomez',
      'Hi Elena — our external counsel team is joining next week for Q4 diligence. They need read-only access to the Architecture RFC and Security folders with inline commenting enabled, while keeping the internal Budget Sheet and Valuation tables completely hidden from their role.',
    );

    const insertBudget = db.prepare(
      'INSERT INTO budget_line (department, category, owner, status, q1_actual, q2_forecast, annual_budget, notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    insertBudget.run(
      'Engineering',
      'Cloud Infrastructure',
      'Devon Patel',
      'approved',
      142000,
      155000,
      620000,
      'Multi-region Postgres replicas',
    );
    insertBudget.run('Engineering', 'AI Inference', 'Devon Patel', 'approved', 48500, 62000, 240000, 'Workspace assistant & summaries');
    insertBudget.run('Product', 'Design Research', 'Sora Takahashi', 'review', 24000, 28000, 110000, 'Enterprise usability studies');
    insertBudget.run('Go-to-Market', 'Customer Events', 'Elena Gomez', 'approved', 65000, 80000, 310000, 'Q2 user summit');
    insertBudget.run('Security', 'SOC 2 & Pen Testing', 'Maya Lin', 'approved', 38000, 18000, 95000, 'Annual Type II audit completed');
  } finally {
    db.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dbPath = resolve(dirname(fileURLToPath(import.meta.url)), 'suite.db');
  seedSuite(dbPath);
  console.log(`Seeded ${dbPath}`);
}
