import { describe, expect, it } from 'vitest';
import es from './es.js';
import fr from './fr.js';
import de from './de.js';
import pt from './pt.js';
import ja from './ja.js';
import ar from './ar.js';

const LOCALES = { es, fr, de, pt, ja, ar } as const;

function holesOf(val: string | { one: string; other: string }): string[] {
  const texts = typeof val === 'string' ? [val] : [val.one, val.other];
  const found = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
      found.add(m[1]!);
    }
  }
  return [...found].sort();
}

describe('kit shared i18n catalog 100% parity', () => {
  const referenceKeys = Object.keys(es).sort();

  it('has over 140 shared keys across every locale with zero missing or empty entries', () => {
    expect(referenceKeys.length).toBeGreaterThanOrEqual(140);
    for (const [lang, table] of Object.entries(LOCALES)) {
      const keys = Object.keys(table).sort();
      expect(keys, `${lang} key parity`).toEqual(referenceKeys);
      for (const key of referenceKeys) {
        const val = table[key as keyof typeof table];
        if (typeof val === 'string') {
          expect(val.trim().length, `${lang}.${key} non-empty`).toBeGreaterThan(0);
        } else {
          expect(val.one.trim().length, `${lang}.${key}.one non-empty`).toBeGreaterThan(0);
          expect(val.other.trim().length, `${lang}.${key}.other non-empty`).toBeGreaterThan(0);
        }
        const refVal = es[key as keyof typeof es];
        expect(typeof val, `${lang}.${key} value shape`).toBe(typeof refVal);
        expect(holesOf(val), `${lang}.${key} placeholder holes`).toEqual(holesOf(refVal));
      }
    }
  });
});
