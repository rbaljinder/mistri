import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pwaOfflinePage } from '../packages/mistri/src/server/app/appPwa.js';

const GROUNDS = { light: '#f8f8f6', dark: '#111111' };

describe('Wave 4 PWA offline page localization & RTL', () => {
  it('renders localized Arabic offline page with dir="rtl" and lang="ar-SA"', () => {
    const html = pwaOfflinePage({ name: 'متجري' }, GROUNDS, 'ar-SA');
    assert.match(html, /lang="ar-SA"/);
    assert.match(html, /dir="rtl"/);
    assert.match(html, /متجري/);
    assert.match(html, /غير متصل/);
  });

  it('renders localized Spanish and Japanese offline pages without RTL attribute', () => {
    const esHtml = pwaOfflinePage({ name: 'Taller', ui: { locale: 'es-MX' } }, GROUNDS);
    assert.match(esHtml, /lang="es-MX"/);
    assert.doesNotMatch(esHtml, /dir="rtl"/);
    assert.match(esHtml, /sin conexión/i);

    const jaHtml = pwaOfflinePage({ name: 'ワークスペース' }, GROUNDS, 'ja');
    assert.match(jaHtml, /lang="ja"/);
    assert.doesNotMatch(jaHtml, /dir="rtl"/);
    assert.match(jaHtml, /オフライン/);
  });

  it('defaults to English when locale is omitted', () => {
    const enHtml = pwaOfflinePage({ name: 'Compass' }, GROUNDS);
    assert.match(enHtml, /lang="en"/);
    assert.doesNotMatch(enHtml, /dir="rtl"/);
    assert.match(enHtml, /Compass is offline/);
  });
});
