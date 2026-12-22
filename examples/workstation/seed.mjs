#!/usr/bin/env node
/** Seed a local SQLite database for the Meridian Research Desk workstation showcase. */
import { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';

/* Forty weekly closes up to the last one, eased between the seven readings a company's row gives: dated, so the
   trend can be narrowed to its last month or quarter. */
const WEEKS = 40;
const LAST_CLOSE = Date.UTC(2026, 6, 24);
function weeklyCloses(readings) {
  const anchors = readings.split(',').map(Number);
  return JSON.stringify(
    Array.from({ length: WEEKS }, (_, week) => {
      const along = (week / (WEEKS - 1)) * (anchors.length - 1);
      const from = Math.min(Math.floor(along), anchors.length - 2);
      const eased = anchors[from] + (anchors[from + 1] - anchors[from]) * (along - from);
      const ripple = week === WEEKS - 1 ? 0 : Math.sin(week * 1.9) * eased * 0.008;
      const date = new Date(LAST_CLOSE - (WEEKS - 1 - week) * 7 * 86_400_000).toISOString().slice(0, 10);
      return { date, value: Number((eased + ripple).toFixed(2)) };
    }),
  );
}

export function seedWorkstation(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS company (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ticker TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        sector TEXT NOT NULL,
        rating TEXT NOT NULL,
        conviction TEXT NOT NULL,
        price REAL NOT NULL,
        target_price REAL NOT NULL,
        change_pct REAL NOT NULL,
        market_cap REAL NOT NULL,
        price_trend TEXT NOT NULL,
        ai_thesis TEXT NOT NULL,
        risk_summary TEXT NOT NULL,
        analyst_notes TEXT NOT NULL
      );
      DELETE FROM company;
    `);
    const insert = db.prepare(`
      INSERT INTO company (
        ticker, name, sector, rating, conviction, price, target_price,
        change_pct, market_cap, price_trend, ai_thesis, risk_summary, analyst_notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const rows = [
      [
        'MRDN',
        'Meridian Silicon',
        'Semiconductors',
        'outperform',
        'high',
        184.4,
        225.0,
        2.84,
        48200000000,
        '168,171,170,175,179,181,184.4',
        'Optical interconnect attach rates accelerated 40% YoY across hyperscale clusters with 64% gross margins.',
        'Customer concentration among top 3 cloud buyers; foundry wafer lead times extending into Q4.',
        'Reiterate Outperform ahead of Q3 earnings; supply checks remain constructive.',
      ],
      [
        'AURA',
        'Aurora Grid Systems',
        'Energy Tech',
        'outperform',
        'high',
        92.15,
        118.0,
        1.62,
        19400000000,
        '84,86,85,88,90,91,92.15',
        'Grid-scale inverter backlog grew to $4.8B with recurring telemetry software crossing 28% of revenue.',
        'Utility interconnection permitting delays in Europe could push two projects by one quarter.',
        'Strong booking visibility through 2027; software mix lifting operating leverage.',
      ],
      [
        'VECT',
        'Vector Cloud Data',
        'Infrastructure',
        'hold',
        'medium',
        67.8,
        72.0,
        -0.94,
        14900000000,
        '72,71,70,69.5,68.8,68.2,67.8',
        'Lakehouse consumption stabilized at 114% net dollar retention as enterprise migrations resume.',
        'Pricing pressure from bundled cloud warehouse offerings compressing incremental seat expansion.',
        'Monitoring net-new workload ramps before revisiting target multiple.',
      ],
      [
        'KINT',
        'Kinetix Robotics',
        'Industrials',
        'review',
        'medium',
        128.5,
        145.0,
        -2.35,
        22600000000,
        '136,135,133,131,130,129,128.5',
        'Autonomous warehouse picking units reached 18-month customer payback with 99.4% fleet uptime.',
        'Component tariff exposure on precision actuators may weigh on near-term hardware gross margin.',
        'Flagged for model refresh after supplier call next Tuesday.',
      ],
      [
        'HELI',
        'Helios BioCompute',
        'Life Sciences',
        'outperform',
        'high',
        54.2,
        74.0,
        4.15,
        8900000000,
        '46,47,48.5,49,51,52.8,54.2',
        'Protein folding inference platform signed three top-10 pharma multi-year enterprise licenses.',
        'Long enterprise procurement cycles create quarterly billings lumpiness.',
        'Top pick in computational biology; pipeline conversion ahead of plan.',
      ],
      [
        'NORD',
        'Nordic Freight AI',
        'Logistics',
        'underperform',
        'low',
        31.9,
        28.0,
        -1.45,
        4100000000,
        '35,34.5,34,33.2,32.8,32.4,31.9',
        'Route optimization SaaS reduces fuel spend 6% per lane but freight volume softness caps upsell.',
        'Spot freight rate compression prompting mid-market renewals to downgrade tiers.',
        'Maintaining cautious stance until carrier volumes inflect.',
      ],
    ];
    const TREND = 9;
    for (const row of rows) insert.run(...row.with(TREND, weeklyCloses(row[TREND])));
  } finally {
    db.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), 'meridian.db'));
  seedWorkstation(target);
  console.log(`Seeded workstation database at ${target}`);
}
