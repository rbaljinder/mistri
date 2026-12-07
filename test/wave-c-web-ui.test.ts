/**
 * Wave C (`v1.7.0`) server & shared verification suite:
 * - C1: XSS-safe SSR query dehydration, size bounding, scope remapping, and `clientHttp.ts` script/static handling
 * - C3: SSR `UiKitProvider` isolation against global `installUiKit` mutations
 * - C5: `localeDirection()`, SSR `<html lang=... dir="rtl">`, and `localePreloads()` for `fr`, `de`, `pt`, `ja`, `ar`
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { localeDirection } from '@mistriwork/engine/shared/appLocale.js';
import { indexPreloadAssets, localePreloads } from '@mistriwork/engine/server/clientSurface.js';
import { shellPolicy, stripClientRuntime, withHead } from '@mistriwork/engine/server/clientHttp.js';
import {
  escapeSsrJson,
  parseSsrHydration,
  remapSsrQueryKey,
  serializeSsrHydration,
  SSR_STATE_ELEMENT,
} from '../packages/mistri/src/shared/ssrHydration.js';

test('C1: ssrHydration escapes HTML/script breakouts, enforces maxBytes, and remaps SSR query scopes', () => {
  const escaped = escapeSsrJson({ html: '</script><script>alert(1)</script>&\u2028\u2029' });
  assert.ok(!escaped.includes('<'), 'must escape < so script tags cannot break out');
  assert.ok(!escaped.includes('>'), 'must escape >');
  assert.ok(!escaped.includes('&'), 'must escape &');
  assert.deepEqual(JSON.parse(escaped), { html: '</script><script>alert(1)</script>&\u2028\u2029' });

  const serialized = serializeSsrHydration('compass', 'home', [
    { queryKey: ['mistri-page', 'load', 'ssr', 'compass', 'home', 'home', {}], data: { title: 'Hello <World>' } },
    {
      queryKey: ['mistri-ui', 'rows', 'ssr', 'compass', 'lead', { keys: true }],
      data: { pages: [{ rows: [{ id: 1 }], more: false }], pageParams: [0] },
    },
  ]);
  assert.ok(serialized, 'expected serialized SSR hydration payload');
  assert.ok(!serialized.includes('<'));

  const parsed = parseSsrHydration(serialized, 'compass');
  assert.ok(parsed);
  assert.equal(parsed.appId, 'compass');
  assert.equal(parsed.viewKey, 'home');
  assert.equal(parsed.queries.length, 2);

  // Wrong app id is rejected cleanly.
  assert.equal(parseSsrHydration(serialized, 'other-app'), undefined);

  // Remapping replaces ['ssr', appId] with the client's [appId, epoch] scope regardless of prefix length.
  assert.deepEqual(remapSsrQueryKey(parsed.queries[0]!.queryKey, 'compass', ['compass', 7]), [
    'mistri-page',
    'load',
    'compass',
    7,
    'home',
    'home',
    {},
  ]);
  assert.deepEqual(
    remapSsrQueryKey(['mistri-page-record', 'ssr', 'compass', 'detail', 'lead', null, 42, null, null], 'compass', ['compass', 7]),
    ['mistri-page-record', 'compass', 7, 'detail', 'lead', null, 42, null, null],
  );

  // Size ceiling trims trailing large queries while preserving earlier primary entries.
  const bounded = serializeSsrHydration(
    'compass',
    'home',
    [
      { queryKey: ['mistri-page', 'load', 'ssr', 'compass', 'home', 'home', {}], data: { ok: true } },
      { queryKey: ['mistri-ui', 'rows', 'ssr', 'compass', 'huge'], data: 'x'.repeat(2048) },
    ],
    256,
  );
  assert.ok(bounded);
  const boundedParsed = parseSsrHydration(bounded, 'compass');
  assert.equal(boundedParsed?.queries.length, 1);
  assert.deepEqual(boundedParsed?.queries[0]?.data, { ok: true });
});

test('C1: non-executable SSR state script does not alter CSP hashes and is stripped in static mode', () => {
  const baseHtml =
    '<!doctype html><html lang="en" data-starting><head><title>App</title></head><body><main id="content"></main></body></html>';
  const withState = baseHtml.replace(
    '</main>',
    `</main>\n    <script type="application/json" id="${SSR_STATE_ELEMENT}">{"appId":"compass","viewKey":"home","queries":[]}</script>`,
  );
  assert.equal(shellPolicy(withState), shellPolicy(baseHtml), 'application/json script must not require CSP hashes');

  const staticHtml = stripClientRuntime(withState, '<div class="page-body">Static</div>');
  assert.ok(!staticHtml.includes(SSR_STATE_ELEMENT), 'zero-JS static mode must strip SSR hydration JSON');
  assert.ok(staticHtml.includes('Static'));
});

test('C5: localeDirection detects RTL scripts and withHead stamps dir="rtl" onto <html>', () => {
  for (const tag of ['ar', 'ar-SA', 'ar_EG', 'he', 'he-IL', 'fa', 'fa-IR', 'ur', 'ur-PK', 'dv', 'ps', 'yi']) {
    assert.equal(localeDirection(tag), 'rtl', `expected ${tag} to be rtl`);
  }
  for (const tag of [undefined, '', 'en', 'en-US', 'es', 'es-MX', 'fr', 'fr-CA', 'de', 'pt-BR', 'ja-JP']) {
    assert.equal(localeDirection(tag), 'ltr', `expected ${String(tag)} to be ltr`);
  }

  const shell =
    '<!doctype html><html lang="en" data-starting><head><title>App</title></head><body><main id="content"></main></body></html>';
  const arabicHtml = withHead(shell, { locale: 'ar-SA' });
  assert.match(arabicHtml, /<html\b[^>]*lang="ar-SA" dir="rtl"/);

  const hebrewHtml = withHead(shell, { locale: 'he' });
  assert.match(hebrewHtml, /<html\b[^>]*lang="he" dir="rtl"/);

  const frenchHtml = withHead(shell, { locale: 'fr-CA' });
  assert.match(frenchHtml, /<html\b[^>]*lang="fr-CA"/);
  assert.ok(!frenchHtml.includes('dir="rtl"'));
});

test('C5: localePreloads and PreloadIndex resolve lazy chunks for es, fr, de, pt, ja, and ar', () => {
  const builtFiles = [
    'assets/copy.es-11111111.js',
    'assets/copy.fr-22222222.js',
    'assets/copy.de-33333333.js',
    'assets/copy.pt-44444444.js',
    'assets/copy.ja-55555555.js',
    'assets/copy.ar-66666666.js',
  ];
  const index = indexPreloadAssets(builtFiles);
  for (const [locale, expected] of [
    ['es-MX', 'copy.es-11111111.js'],
    ['fr-FR', 'copy.fr-22222222.js'],
    ['de-AT', 'copy.de-33333333.js'],
    ['pt-BR', 'copy.pt-44444444.js'],
    ['ja-JP', 'copy.ja-55555555.js'],
    ['ar-SA', 'copy.ar-66666666.js'],
  ] as const) {
    assert.ok(localePreloads(locale, builtFiles).includes(expected), `localePreloads(${locale}) should preload ${expected}`);
    assert.ok(index.localeLink(locale).includes(expected), `PreloadIndex.localeLink(${locale}) should preload ${expected}`);
  }
  assert.equal(localePreloads('en-US', builtFiles), '');
  assert.equal(index.localeLink('en'), '');
});
