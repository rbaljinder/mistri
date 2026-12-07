/**
 * Self-hosted, zero-CDN OpenAPI 3.1 Explorer & interactive reference, served at
 * `/api/apps/<app-id>/v<version>/$docs` when `api.explorer` is enabled.
 *
 * Security & privacy invariants:
 * - Contains no secrets and no private spec data in the HTML shell; it loads
 *   `/$openapi` from the same origin (anonymously only when `api.publicSpec`
 *   is true, otherwise with the bearer token the operator pastes in memory).
 * - Never sends browser cookies (`credentials: 'omit'` on every fetch).
 * - Strict CSP with exact SHA-256 script hashes and no external hosts.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

interface ApiExplorerOptions {
  readonly appId: string;
  readonly appName: string;
  readonly version: number;
  readonly publicSpec: boolean;
  readonly basePath?: string;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escapeJsonScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/** Render the self-contained HTML page for an App API Explorer. */
export function renderApiExplorerHtml(options: ApiExplorerOptions): string {
  const prefix = (options.basePath ?? '').replace(/\/+$/, '');
  const apiBase = `${prefix}/api/apps/${encodeURIComponent(options.appId)}/v${options.version}`;
  const title = `${options.appName} API v${options.version} — Explorer`;
  const config = escapeJsonScript({
    appId: options.appId,
    appName: options.appName,
    version: options.version,
    publicSpec: options.publicSpec,
    apiBase,
  });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<title>${escapeHtml(title)}</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f6f6f3;
  --surface: #ffffff;
  --surface-2: #f1f1ed;
  --ink: #171715;
  --muted: #5c5c56;
  --subtle: #787870;
  --line: #dfdfd8;
  --line-strong: #171715;
  --accent: #2d5a3d;
  --accent-bg: #ebf3ee;
  --accent-ink: #ffffff;
  --get: #1f5c3a;
  --get-bg: #e8f3ec;
  --post: #1d4b82;
  --post-bg: #e7eff8;
  --warn: #8a5200;
  --warn-bg: #fdf2e0;
  --bad: #a62424;
  --bad-bg: #fcebeb;
  --code-bg: #17181a;
  --code-ink: #e9ecf0;
  --code-key: #9ecbff;
  --code-str: #a5e0b8;
  --code-num: #f5c97a;
  --code-bool: #e6a8d7;
  --focus: #2d5a3d;
  --radius: 3px;
  --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
}
:root[data-theme="dark"] {
  --bg: #111211;
  --surface: #171817;
  --surface-2: #1f201e;
  --ink: #ebebea;
  --muted: #a1a19a;
  --subtle: #7f7f78;
  --line: #2c2d2a;
  --line-strong: #d8d8d2;
  --accent: #6cb886;
  --accent-bg: #1a2c20;
  --accent-ink: #0f1611;
  --get: #7ad096;
  --get-bg: #16291d;
  --post: #7db4f0;
  --post-bg: #162436;
  --warn: #f0b65b;
  --warn-bg: #2c2210;
  --bad: #f07b7b;
  --bad-bg: #2e1717;
  --code-bg: #0c0d0c;
  --code-ink: #e6e9ed;
  --code-key: #8ec3ff;
  --code-str: #8ee0a8;
  --code-num: #f4c87a;
  --code-bool: #e5a3d6;
  --focus: #6cb886;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #111211;
    --surface: #171817;
    --surface-2: #1f201e;
    --ink: #ebebea;
    --muted: #a1a19a;
    --subtle: #7f7f78;
    --line: #2c2d2a;
    --line-strong: #d8d8d2;
    --accent: #6cb886;
    --accent-bg: #1a2c20;
    --accent-ink: #0f1611;
    --get: #7ad096;
    --get-bg: #16291d;
    --post: #7db4f0;
    --post-bg: #162436;
    --warn: #f0b65b;
    --warn-bg: #2c2210;
    --bad: #f07b7b;
    --bad-bg: #2e1717;
    --code-bg: #0c0d0c;
    --code-ink: #e6e9ed;
    --code-key: #8ec3ff;
    --code-str: #8ee0a8;
    --code-num: #f4c87a;
    --code-bool: #e5a3d6;
    --focus: #6cb886;
  }
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  font: 13.5px/1.5 var(--sans);
  color: var(--ink);
  background: var(--bg);
  display: grid;
  grid-template-rows: auto 1fr;
  overflow: hidden;
}
button, input, textarea, select { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }

/* Top bar */
.topbar {
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 0 16px;
  min-height: 50px;
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.brand { display: flex; align-items: center; gap: 8px; min-width: 0; }
.brand-name { font-weight: 600; font-size: 14px; letter-spacing: -0.01em; white-space: nowrap; }
.pill {
  font: 600 11px/1 var(--mono);
  padding: 4px 6px;
  border-radius: var(--radius);
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--muted);
  white-space: nowrap;
}
.base-url {
  font: 12px/1 var(--mono);
  color: var(--muted);
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 5px 8px;
  cursor: pointer;
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.base-url:hover { border-color: var(--muted); color: var(--ink); }
.spacer { flex: 1; }
.topbar-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.auth-box {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 3px 6px;
}
.auth-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--subtle); flex: none; }
.auth-dot.on { background: var(--get); }
.auth-input {
  border: 0;
  background: transparent;
  width: 210px;
  font: 12px/1.3 var(--mono);
  padding: 3px 4px;
  outline: none;
}
.btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  min-height: 28px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--ink);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease;
}
.btn:hover { background: var(--surface-2); border-color: var(--muted); }
.btn.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
  font-weight: 600;
}
.btn.primary:hover { filter: brightness(1.06); }
.btn.quiet { border-color: transparent; background: transparent; color: var(--muted); }
.btn.quiet:hover { color: var(--ink); background: var(--surface-2); }
.btn.sm { min-height: 24px; padding: 2px 7px; font-size: 11.5px; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }

/* Workspace shell */
.shell {
  display: grid;
  grid-template-columns: 280px minmax(0, 1fr);
  min-height: 0;
  overflow: hidden;
}
.sidebar {
  background: var(--surface);
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.search-wrap { padding: 10px 12px; border-bottom: 1px solid var(--line); }
.search-input {
  width: 100%;
  padding: 6px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--bg);
  font-size: 12.5px;
}
.nav-scroll { flex: 1; overflow-y: auto; padding: 8px 0 24px; }
.nav-group { margin-bottom: 10px; }
.nav-group-label {
  padding: 6px 14px 4px;
  font: 600 11px/1.2 var(--sans);
  color: var(--subtle);
  letter-spacing: 0.03em;
  text-transform: uppercase;
  display: flex;
  justify-content: space-between;
}
.nav-item {
  width: 100%;
  text-align: left;
  border: 0;
  background: transparent;
  padding: 6px 14px;
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  color: var(--ink);
  font-size: 12.5px;
  border-left: 2px solid transparent;
}
.nav-item:hover { background: var(--surface-2); }
.nav-item.active { background: var(--accent-bg); border-left-color: var(--accent); font-weight: 600; }
.nav-path {
  font: 12px/1.3 var(--mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}
.method {
  font: 700 10px/1 var(--mono);
  padding: 3px 5px;
  border-radius: 2px;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  min-width: 36px;
  text-align: center;
  flex: none;
}
.method.GET { color: var(--get); background: var(--get-bg); }
.method.POST { color: var(--post); background: var(--post-bg); }
.method.SCHEMA { color: var(--muted); background: var(--surface-2); border: 1px solid var(--line); min-width: 18px; padding: 2px 4px; }

/* Main pane */
.main { overflow-y: auto; padding: 28px 36px 72px; min-width: 0; }
.container { max-width: 1120px; margin: 0 auto; }
.op-head { border-bottom: 2px solid var(--line-strong); padding-bottom: 14px; margin-bottom: 22px; }
.op-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.op-path { font: 600 16px/1.3 var(--mono); word-break: break-all; }
.op-path .param { color: var(--accent); }
.op-summary { margin: 8px 0 0; font-size: 14px; color: var(--muted); }
.op-meta { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; align-items: center; }
.badge {
  font: 500 11px/1.2 var(--mono);
  padding: 3px 7px;
  border-radius: var(--radius);
  background: var(--surface);
  border: 1px solid var(--line);
  color: var(--muted);
}
.badge.warn { color: var(--warn); background: var(--warn-bg); border-color: transparent; }
.badge.good { color: var(--get); background: var(--get-bg); border-color: transparent; }

.op-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 28px;
  align-items: start;
}
.section { margin-bottom: 26px; }
.section-title {
  font: 600 12px/1.2 var(--sans);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
  border-bottom: 1px solid var(--line);
  padding-bottom: 6px;
  margin: 0 0 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

/* Tables & Forms */
.param-list { display: flex; flex-direction: column; gap: 10px; }
.param-row {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 10px 12px;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(180px, 240px);
  gap: 10px 14px;
  align-items: start;
}
.param-name { font: 600 12.5px/1.3 var(--mono); display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.req { color: var(--bad); font: 600 10.5px/1 var(--sans); }
.loc { font: 500 10.5px/1 var(--mono); color: var(--subtle); padding: 2px 5px; background: var(--surface-2); border-radius: 2px; }
.param-type { font: 11.5px/1.3 var(--mono); color: var(--muted); margin-top: 2px; }
.param-desc { font-size: 12px; color: var(--muted); margin-top: 4px; }
.param-control { display: flex; flex-direction: column; gap: 5px; }
.field-input, .field-select, .field-textarea {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--bg);
  font: 12.5px/1.35 var(--mono);
}
.field-textarea { min-height: 150px; resize: vertical; line-height: 1.45; }
.control-helpers { display: flex; gap: 6px; flex-wrap: wrap; }

/* Console / Try-it panel */
.console-box {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  overflow: hidden;
  position: sticky;
  top: 0;
}
.console-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: var(--surface-2);
}
.console-body { padding: 12px; display: flex; flex-direction: column; gap: 12px; }
.code-block {
  background: var(--code-bg);
  color: var(--code-ink);
  font: 12px/1.5 var(--mono);
  padding: 10px 12px;
  border-radius: var(--radius);
  overflow-x: auto;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 440px;
  overflow-y: auto;
}
.tok-key { color: var(--code-key); }
.tok-str { color: var(--code-str); }
.tok-num { color: var(--code-num); }
.tok-bool { color: var(--code-bool); }

.resp-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.status-pill {
  font: 700 11.5px/1 var(--mono);
  padding: 4px 7px;
  border-radius: var(--radius);
}
.status-pill.ok { color: var(--get); background: var(--get-bg); }
.status-pill.warn { color: var(--warn); background: var(--warn-bg); }
.status-pill.bad { color: var(--bad); background: var(--bad-bg); }
.headers-box {
  font: 11.5px/1.45 var(--mono);
  color: var(--muted);
  background: var(--surface-2);
  padding: 8px 10px;
  border-radius: var(--radius);
  border: 1px solid var(--line);
  word-break: break-all;
}

/* Response tabs & Schema viewer */
.tabs { display: flex; gap: 4px; flex-wrap: wrap; margin-bottom: 10px; }
.tab {
  font: 600 11.5px/1 var(--mono);
  padding: 5px 9px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}
.tab.active { background: var(--ink); color: var(--surface); border-color: var(--ink); }
.schema-tree {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 10px 12px;
  font-size: 12.5px;
}
.schema-prop {
  padding: 5px 0;
  border-top: 1px solid var(--line);
}
.schema-prop:first-child { border-top: 0; padding-top: 0; }
.schema-prop-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-family: var(--mono); font-size: 12px; }
.schema-children { margin-left: 14px; padding-left: 10px; border-left: 1px solid var(--line); margin-top: 4px; }
.schema-note { font-size: 11.5px; color: var(--muted); margin-top: 2px; }

/* Empty & banner states */
.banner {
  background: var(--surface);
  border: 1px solid var(--line);
  border-left: 3px solid var(--accent);
  border-radius: var(--radius);
  padding: 16px 18px;
  margin-bottom: 18px;
}
.banner.error { border-left-color: var(--bad); }
.banner h2 { margin: 0 0 6px; font-size: 15px; }
.banner p { margin: 4px 0; color: var(--muted); }
.overview-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; margin: 16px 0 24px; }
.stat {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 12px 14px;
}
.stat-label { font-size: 11.5px; color: var(--muted); }
.stat-val { font: 600 22px/1.2 var(--mono); margin-top: 4px; }

@media (max-width: 980px) {
  .op-grid { grid-template-columns: 1fr; }
  .console-box { position: static; }
}
@media (max-width: 760px) {
  body { overflow: auto; }
  .shell { grid-template-columns: 1fr; overflow: visible; }
  .sidebar { border-right: 0; border-bottom: 1px solid var(--line); max-height: 280px; }
  .main { padding: 18px 16px 48px; overflow: visible; }
  .param-row { grid-template-columns: 1fr; }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-name" id="app-name">${escapeHtml(options.appName)}</span>
    <span class="pill" id="api-version">v${options.version}</span>
    <span class="pill">OpenAPI 3.1</span>
  </div>
  <button type="button" class="base-url" id="copy-base" title="Click to copy API base URL">${escapeHtml(apiBase)}</button>
  <div class="spacer"></div>
  <div class="topbar-actions">
    <div class="auth-box" title="Bearer token kept in memory only (never cookies)">
      <span class="auth-dot" id="auth-dot"></span>
      <input type="password" class="auth-input" id="token-input" placeholder="Bearer token…" autocomplete="off" spellcheck="false">
      <button type="button" class="btn sm quiet" id="toggle-token" title="Show/hide token">Show</button>
      <button type="button" class="btn sm primary" id="apply-token">Load</button>
      <button type="button" class="btn sm quiet" id="clear-token" title="Clear token">Clear</button>
    </div>
    <button type="button" class="btn" id="dl-json">JSON</button>
    <button type="button" class="btn" id="dl-yaml">YAML</button>
    <button type="button" class="btn quiet" id="theme-btn" title="Toggle light/dark">Theme</button>
  </div>
</header>

<div class="shell">
  <aside class="sidebar">
    <div class="search-wrap">
      <input type="search" class="search-input" id="search-input" placeholder="Filter endpoints &amp; schemas (/)…">
    </div>
    <nav class="nav-scroll" id="nav"></nav>
  </aside>
  <main class="main">
    <div class="container" id="main"></div>
  </main>
</div>

<script id="mistri-explorer-config" type="application/json">${config}</script>
<script>
(() => {
  const cfg = JSON.parse(document.getElementById('mistri-explorer-config').textContent);
  const state = {
    token: '',
    spec: null,
    error: null,
    loading: false,
    filter: '',
    selection: { kind: 'overview' },
    values: {},
    bodies: {},
    responses: {},
    respTabs: {},
  };

  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      node.append(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  };

  function fullBase() {
    return location.origin + cfg.apiBase;
  }

  function authHeaders() {
    return state.token ? { Authorization: 'Bearer ' + state.token } : {};
  }

  function randomIdempotencyKey() {
    if (crypto.randomUUID) return 'explorer-' + crypto.randomUUID();
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    return 'explorer-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function resolveRef(schema, seen = new Set()) {
    if (!schema || typeof schema !== 'object') return schema;
    if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/components/schemas/')) {
      const name = schema.$ref.slice('#/components/schemas/'.length);
      if (seen.has(name)) return { type: 'object', description: 'Ref: ' + name };
      const next = new Set(seen);
      next.add(name);
      const target = state.spec && state.spec.components && state.spec.components.schemas && state.spec.components.schemas[name];
      return target ? resolveRef(target, next) : schema;
    }
    return schema;
  }

  function sampleFromSchema(raw, depth = 0) {
    if (depth > 6) return {};
    const s = resolveRef(raw);
    if (!s || typeof s !== 'object') return null;
    if ('const' in s) return s.const;
    if ('default' in s) return s.default;
    if (Array.isArray(s.enum) && s.enum.length) return s.enum[0];
    if (Array.isArray(s.anyOf) && s.anyOf.length) {
      const nonNull = s.anyOf.find((x) => resolveRef(x)?.type !== 'null');
      return sampleFromSchema(nonNull || s.anyOf[0], depth + 1);
    }
    if (Array.isArray(s.oneOf) && s.oneOf.length) return sampleFromSchema(s.oneOf[0], depth + 1);
    const t = Array.isArray(s.type) ? s.type.find((x) => x !== 'null') || s.type[0] : s.type;
    if (t === 'object' || s.properties) {
      const out = {};
      const req = new Set(Array.isArray(s.required) ? s.required : []);
      for (const [k, v] of Object.entries(s.properties || {})) {
        if (k === 'chosen' && !req.has(k)) continue;
        out[k] = sampleFromSchema(v, depth + 1);
      }
      return out;
    }
    if (t === 'array') return [sampleFromSchema(s.items, depth + 1)];
    if (t === 'boolean') return false;
    if (t === 'integer') return s.minimum !== undefined ? s.minimum : 1;
    if (t === 'number') return 0;
    if (t === 'string') {
      if (s.format === 'date') return '2026-01-15';
      if (s.format === 'date-time') return '2026-01-15T12:00:00Z';
      if (s.format === 'decimal') return '0.00';
      if (s.format === 'uuid') return '00000000-0000-4000-8000-000000000001';
      return '';
    }
    return null;
  }

  function highlightJson(text) {
    const frag = document.createDocumentFragment();
    const re = /("(?:\\\\u[a-fA-F0-9]{4}|\\\\[^u]|[^\\\\"])*"(?:\\s*:)?|\\b(?:true|false|null)\\b|-?\\d+(?:\\.\\d*)?(?:[eE][+-]?\\d+)?)/g;
    let last = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      if (match.index > last) frag.append(text.slice(last, match.index));
      const tok = match[0];
      let cls = 'tok-num';
      if (tok.startsWith('"')) cls = tok.endsWith(':') ? 'tok-key' : 'tok-str';
      else if (tok === 'true' || tok === 'false' || tok === 'null') cls = 'tok-bool';
      frag.append(el('span', { class: cls, text: tok }));
      last = re.lastIndex;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function extractOperations(spec) {
    const ops = [];
    for (const [path, entry] of Object.entries(spec.paths || {})) {
      if (!entry || typeof entry !== 'object') continue;
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        const op = entry[method];
        if (!op) continue;
        const isCmd = path.includes('/commands/');
        const isView = path.startsWith('/views/');
        const isMeta = path.startsWith('/$');
        const seg = path.split('/').filter(Boolean)[0] || 'api';
        const group = isMeta ? 'Platform' : isView ? 'Views' : isCmd ? 'Commands' : 'Resources';
        ops.push({
          key: method.toUpperCase() + ' ' + path,
          method: method.toUpperCase(),
          path,
          group,
          resource: isView ? path.slice('/views/'.length) : seg,
          op,
        });
      }
    }
    return ops;
  }

  function opParams(op) {
    return Array.isArray(op.parameters) ? op.parameters : [];
  }

  function ensureOpState(item) {
    if (!state.values[item.key]) {
      const vals = {};
      for (const p of opParams(item.op)) {
        if (p.in === 'header' && p.name.toLowerCase() === 'idempotency-key') vals[p.in + ':' + p.name] = randomIdempotencyKey();
        else if (p.schema && 'default' in p.schema) vals[p.in + ':' + p.name] = '';
        else vals[p.in + ':' + p.name] = '';
      }
      state.values[item.key] = vals;
    }
    if (!(item.key in state.bodies) && item.op.requestBody) {
      const schema = item.op.requestBody.content && item.op.requestBody.content['application/json'] && item.op.requestBody.content['application/json'].schema;
      state.bodies[item.key] = JSON.stringify(sampleFromSchema(schema) ?? {}, null, 2);
    }
  }

  function buildRequest(item) {
    ensureOpState(item);
    const vals = state.values[item.key];
    let path = item.path;
    const query = [];
    const headers = { ...authHeaders() };
    for (const p of opParams(item.op)) {
      const v = (vals[p.in + ':' + p.name] || '').trim();
      if (p.in === 'path') {
        path = path.replace('{' + p.name + '}', v ? encodeURIComponent(v) : '{' + p.name + '}');
      } else if (p.in === 'query' && v !== '') {
        query.push(encodeURIComponent(p.name) + '=' + encodeURIComponent(v));
      } else if (p.in === 'header' && v !== '') {
        headers[p.name] = v;
      }
    }
    const url = cfg.apiBase + path + (query.length ? '?' + query.join('&') : '');
    const fullUrl = location.origin + url;
    const hasBody = item.method !== 'GET' && item.op.requestBody;
    if (hasBody) headers['Content-Type'] = 'application/json';
    const body = hasBody ? state.bodies[item.key] : undefined;
    return { url, fullUrl, headers, body, method: item.method };
  }

  function shQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\\\''") + "'";
  }

  function curlSnippet(item) {
    const req = buildRequest(item);
    const parts = ['curl -i -X ' + req.method + ' ' + shQuote(req.fullUrl)];
    for (const [k, v] of Object.entries(req.headers)) {
      if (k.toLowerCase() === 'authorization') {
        parts.push('  -H "Authorization: Bearer $TOKEN"');
      } else {
        parts.push('  -H ' + shQuote(k + ': ' + v));
      }
    }
    if (req.body !== undefined) {
      let compact = req.body.trim();
      try { compact = JSON.stringify(JSON.parse(compact)); } catch {}
      parts.push('  -d ' + shQuote(compact));
    }
    return parts.join(' \\\\\\n');
  }

  async function runRequest(item) {
    const req = buildRequest(item);
    const started = performance.now();
    state.responses[item.key] = { loading: true };
    renderMain();
    try {
      const res = await fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        credentials: 'omit',
      });
      const elapsed = Math.round(performance.now() - started);
      const text = await res.text();
      const hdrs = {};
      res.headers.forEach((v, k) => { hdrs[k] = v; });
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      state.responses[item.key] = {
        status: res.status,
        statusText: res.statusText,
        elapsed,
        bytes: text.length,
        headers: hdrs,
        text,
        parsed,
      };
    } catch (err) {
      state.responses[item.key] = {
        error: err instanceof Error ? err.message : String(err),
      };
    }
    renderMain();
  }

  async function runPrepare(item) {
    ensureOpState(item);
    const vals = state.values[item.key];
    let path = item.path + '/prepare';
    for (const p of opParams(item.op)) {
      if (p.in === 'path') {
        const v = (vals[p.in + ':' + p.name] || '').trim();
        if (!v) {
          state.responses[item.key] = { error: 'Enter path parameter "' + p.name + '" first before preparing.' };
          renderMain();
          return;
        }
        path = path.replace('{' + p.name + '}', encodeURIComponent(v));
      }
    }
    try {
      const res = await fetch(cfg.apiBase + path, { method: 'GET', headers: authHeaders(), credentials: 'omit' });
      const etag = res.headers.get('etag');
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch {}
      if (res.ok) {
        const tag = etag || (parsed && parsed.version !== undefined ? '"' + parsed.version + '"' : '');
        if (tag) vals['header:If-Match'] = tag;
      }
      state.responses[item.key] = {
        status: res.status,
        statusText: 'PREPARE ' + res.statusText,
        elapsed: 0,
        bytes: text.length,
        headers: etag ? { etag } : {},
        text,
        parsed,
      };
    } catch (err) {
      state.responses[item.key] = { error: err instanceof Error ? err.message : String(err) };
    }
    renderMain();
  }

  function renderSchemaTree(raw, depth = 0, seen = new Set()) {
    if (raw === true) return el('span', { class: 'param-type', text: 'any' });
    if (raw === false) return el('span', { class: 'param-type', text: 'never' });
    if (!raw || typeof raw !== 'object') return el('span', { class: 'param-type', text: 'unknown' });
    if (typeof raw.$ref === 'string' && raw.$ref.startsWith('#/components/schemas/')) {
      const refName = raw.$ref.slice('#/components/schemas/'.length);
      if (seen.has(refName) || depth > 5) return el('span', { class: 'param-type', text: refName });
      const next = new Set(seen);
      next.add(refName);
      const target = state.spec && state.spec.components && state.spec.components.schemas && state.spec.components.schemas[refName];
      return target ? renderSchemaTree(target, depth, next) : el('span', { class: 'param-type', text: refName });
    }
    const typeLabel = (s) => {
      if (!s || typeof s !== 'object') return 'unknown';
      if (typeof s.$ref === 'string') return s.$ref.slice('#/components/schemas/'.length);
      if ('const' in s) return JSON.stringify(s.const);
      if (Array.isArray(s.enum)) return s.enum.map((x) => JSON.stringify(x)).join(' | ');
      if (Array.isArray(s.anyOf)) return s.anyOf.map(typeLabel).join(' | ');
      if (Array.isArray(s.oneOf)) return s.oneOf.map(typeLabel).join(' | ');
      const t = Array.isArray(s.type) ? s.type.join(' | ') : (s.type || (s.properties ? 'object' : 'any'));
      if (t === 'array') return 'array<' + typeLabel(s.items) + '>';
      return s.format ? t + ' (' + s.format + ')' : t;
    };
    if (raw.properties) {
      const req = new Set(Array.isArray(raw.required) ? raw.required : []);
      const wrap = el('div', { class: depth === 0 ? 'schema-tree' : 'schema-children' });
      for (const [prop, child] of Object.entries(raw.properties)) {
        const resolved = resolveRef(child);
        const nested = resolved && (resolved.properties || (resolved.type === 'array' && resolveRef(resolved.items)?.properties));
        const row = el('div', { class: 'schema-prop' },
          el('div', { class: 'schema-prop-head' },
            el('strong', { text: prop }),
            req.has(prop) ? el('span', { class: 'req', text: 'required' }) : null,
            el('span', { class: 'param-type', text: typeLabel(child) }),
          ),
          resolved && resolved.description ? el('div', { class: 'schema-note', text: resolved.description }) : null,
          resolved && resolved.pattern ? el('div', { class: 'schema-note', text: 'pattern: ' + resolved.pattern }) : null,
          nested && depth < 4
            ? renderSchemaTree(resolved.type === 'array' ? resolved.items : child, depth + 1, seen)
            : null,
        );
        wrap.append(row);
      }
      return wrap;
    }
    return el('div', { class: depth === 0 ? 'schema-tree' : 'schema-children' },
      el('div', { class: 'param-type', text: typeLabel(raw) }),
      raw.description ? el('div', { class: 'schema-note', text: raw.description }) : null,
    );
  }

  function renderPathHighlighted(path) {
    const span = el('span', { class: 'op-path' });
    const parts = path.split(/(\\{[^}]+\\})/g);
    for (const part of parts) {
      if (part.startsWith('{') && part.endsWith('}')) span.append(el('span', { class: 'param', text: part }));
      else span.append(part);
    }
    return span;
  }

  function formatNavLabel(item) {
    const p = item.path;
    const rcpt = /^\\/commands\\/([^/]+)\\/v[0-9]+\\/receipts\\/[^/]+$/.exec(p);
    if (rcpt) return 'receipt · ' + rcpt[1];
    const prep = /^\\/([^/]+)\\/[^/]+\\/commands\\/([^/]+)\\/v[0-9]+\\/prepare$/.exec(p);
    if (prep) return 'prepare · ' + prep[2];
    const cmd = /^\\/([^/]+)(?:\\/[^/]+)?\\/commands\\/([^/]+)\\/v[0-9]+$/.exec(p);
    if (cmd) return cmd[1] + ' · ' + cmd[2];
    const topCmd = /^\\/commands\\/([^/]+)\\/v[0-9]+$/.exec(p);
    if (topCmd) return topCmd[1];
    return p;
  }

  function commandSortRank(item) {
    if (item.method === 'POST') return 0;
    if (item.path.endsWith('/prepare')) return 1;
    if (item.path.includes('/receipts/')) return 2;
    return 3;
  }

  function renderNav() {
    const nav = $('nav');
    nav.innerHTML = '';
    nav.append(
      el('div', { class: 'nav-group' },
        el('button', {
          type: 'button',
          class: 'nav-item' + (state.selection.kind === 'overview' ? ' active' : ''),
          onclick: () => { state.selection = { kind: 'overview' }; render(); },
        }, el('span', { text: 'Overview' })),
      ),
    );
    if (!state.spec) return;
    const q = state.filter.trim().toLowerCase();
    const ops = extractOperations(state.spec).filter((item) => {
      if (!q) return true;
      return item.path.toLowerCase().includes(q)
        || item.method.toLowerCase().includes(q)
        || String(item.op.summary || '').toLowerCase().includes(q)
        || String(item.op.operationId || '').toLowerCase().includes(q);
    });
    for (const group of ['Resources', 'Views', 'Commands', 'Platform']) {
      const items = ops.filter((o) => o.group === group);
      if (!items.length) continue;
      if (group === 'Commands') {
        items.sort((a, b) => commandSortRank(a) - commandSortRank(b) || a.path.localeCompare(b.path));
      }
      const box = el('div', { class: 'nav-group' },
        el('div', { class: 'nav-group-label' }, el('span', { text: group }), el('span', { text: String(items.length) })),
      );
      for (const item of items) {
        const active = state.selection.kind === 'op' && state.selection.key === item.key;
        box.append(
          el('button', {
            type: 'button',
            class: 'nav-item' + (active ? ' active' : ''),
            title: item.method + ' ' + item.path + (item.op.summary ? ' — ' + item.op.summary : ''),
            onclick: () => { state.selection = { kind: 'op', key: item.key }; render(); },
          },
            el('span', { class: 'method ' + item.method, text: item.method }),
            el('span', { class: 'nav-path', text: formatNavLabel(item) }),
          ),
        );
      }
      nav.append(box);
    }
    const schemas = Object.keys((state.spec.components && state.spec.components.schemas) || {})
      .filter((name) => !q || name.toLowerCase().includes(q));
    if (schemas.length) {
      const box = el('div', { class: 'nav-group' },
        el('div', { class: 'nav-group-label' }, el('span', { text: 'Schemas' }), el('span', { text: String(schemas.length) })),
      );
      for (const name of schemas) {
        const active = state.selection.kind === 'schema' && state.selection.name === name;
        box.append(
          el('button', {
            type: 'button',
            class: 'nav-item' + (active ? ' active' : ''),
            onclick: () => { state.selection = { kind: 'schema', name }; render(); },
          },
            el('span', { class: 'method SCHEMA', text: '{}' }),
            el('span', { class: 'nav-path', text: name }),
          ),
        );
      }
      nav.append(box);
    }
  }

  function renderOverview() {
    const frag = document.createDocumentFragment();
    if (state.loading) {
      frag.append(el('div', { class: 'banner' }, el('h2', { text: 'Loading OpenAPI specification…' })));
      return frag;
    }
    if (state.error) {
      frag.append(
        el('div', { class: 'banner error' },
          el('h2', { text: 'Could not load OpenAPI specification' }),
          el('p', { text: state.error }),
          !cfg.publicSpec && !state.token
            ? el('p', { text: 'This API requires a Bearer token to inspect /$openapi. Paste a token in the top bar and click Load.' })
            : null,
        ),
      );
      return frag;
    }
    if (!state.spec) {
      frag.append(
        el('div', { class: 'banner' },
          el('h2', { text: 'Authorize to explore this API' }),
          el('p', { text: 'Paste an App API Bearer token in the top bar and click Load. The server returns the OpenAPI 3.1 contract narrowed to that token.' }),
          el('p', { text: 'To allow anonymous documentation browsing, set api.publicSpec: true in app.ts.' }),
        ),
      );
      return frag;
    }
    const ops = extractOperations(state.spec);
    const schemas = Object.keys((state.spec.components && state.spec.components.schemas) || {});
    const reads = ops.filter((o) => o.group !== 'Commands').length;
    const cmds = ops.filter((o) => o.group === 'Commands').length;
    frag.append(
      el('div', { class: 'op-head' },
        el('div', { class: 'op-title-row' },
          el('h1', { style: 'margin:0;font-size:22px;letter-spacing:-0.02em', text: state.spec.info?.title || cfg.appName }),
          el('span', { class: 'pill', text: 'v' + (state.spec.info?.version || cfg.version) }),
          el('span', { class: 'pill', text: 'OpenAPI ' + (state.spec.openapi || '3.1.0') }),
        ),
        state.spec.info?.description ? el('p', { class: 'op-summary', text: state.spec.info.description }) : null,
        el('div', { class: 'op-meta' },
          el('span', { class: 'badge', text: 'Base: ' + fullBase() }),
          state.spec['x-mistri-integer-representation']
            ? el('span', { class: 'badge', text: 'Integers: ' + state.spec['x-mistri-integer-representation'] })
            : null,
          state.spec['x-mistri-consistency']
            ? el('span', { class: 'badge', text: 'Consistency: ' + state.spec['x-mistri-consistency'] })
            : null,
          el('span', { class: state.token ? 'badge good' : 'badge', text: state.token ? 'Token-scoped contract' : 'Public contract' }),
        ),
      ),
      el('div', { class: 'overview-grid' },
        el('div', { class: 'stat' }, el('div', { class: 'stat-label', text: 'Total Operations' }), el('div', { class: 'stat-val', text: String(ops.length) })),
        el('div', { class: 'stat' }, el('div', { class: 'stat-label', text: 'Reads & Views' }), el('div', { class: 'stat-val', text: String(reads) })),
        el('div', { class: 'stat' }, el('div', { class: 'stat-label', text: 'Commands & Writes' }), el('div', { class: 'stat-val', text: String(cmds) })),
        el('div', { class: 'stat' }, el('div', { class: 'stat-label', text: 'Schemas' }), el('div', { class: 'stat-val', text: String(schemas.length) })),
      ),
      el('div', { class: 'section' },
        el('h2', { class: 'section-title', text: 'Conventions & Authentication' }),
        el('div', { class: 'schema-tree' },
          el('div', { class: 'schema-prop' },
            el('strong', { text: 'Authentication: ' }),
            'Send ', el('code', { text: 'Authorization: Bearer <token>' }), '. Browser cookies are never accepted.',
          ),
          el('div', { class: 'schema-prop' },
            el('strong', { text: 'Optimistic Concurrency & Idempotency: ' }),
            'Targeted commands take a strong ', el('code', { text: 'If-Match: "<rev>"' }), ' (from ', el('code', { text: 'GET …/prepare' }), ') and a client-generated ', el('code', { text: 'Idempotency-Key' }), ' (16–128 chars).',
          ),
          el('div', { class: 'schema-prop' },
            el('strong', { text: 'Spec Formats: ' }),
            'JSON at ', el('code', { text: cfg.apiBase + '/$openapi' }), ' and YAML at ', el('code', { text: cfg.apiBase + '/$openapi.yaml' }), ' (or ', el('code', { text: 'Accept: application/yaml' }), ').',
          ),
        ),
      ),
    );
    return frag;
  }

  function renderOperation(item) {
    ensureOpState(item);
    const vals = state.values[item.key];
    const params = opParams(item.op);
    const resp = state.responses[item.key];
    const isTargetedCmd = item.method === 'POST' && params.some((p) => p.in === 'header' && p.name.toLowerCase() === 'if-match');

    const left = el('div');
    if (params.length) {
      const list = el('div', { class: 'param-list' });
      for (const p of params) {
        const k = p.in + ':' + p.name;
        const s = p.schema || {};
        const isIdem = p.in === 'header' && p.name.toLowerCase() === 'idempotency-key';
        const isIfMatch = p.in === 'header' && p.name.toLowerCase() === 'if-match';
        let control;
        if (Array.isArray(s.enum) && s.enum.length) {
          control = el('select', {
            class: 'field-select',
            onchange: (e) => { vals[k] = e.target.value; updateCurlOnly(item); },
          },
            el('option', { value: '', text: s.default !== undefined ? '(default: ' + s.default + ')' : '(none)' }),
            ...s.enum.map((opt) => el('option', { value: String(opt), text: String(opt), selected: vals[k] === String(opt) })),
          );
        } else if (s.type === 'boolean') {
          control = el('select', {
            class: 'field-select',
            onchange: (e) => { vals[k] = e.target.value; updateCurlOnly(item); },
          },
            el('option', { value: '', text: '(default: ' + String(s.default ?? false) + ')' }),
            el('option', { value: 'true', text: 'true', selected: vals[k] === 'true' }),
            el('option', { value: 'false', text: 'false', selected: vals[k] === 'false' }),
          );
        } else {
          control = el('input', {
            type: 'text',
            class: 'field-input',
            value: vals[k] || '',
            placeholder: s.default !== undefined ? String(s.default) : (isIfMatch ? '"0"' : p.name),
            oninput: (e) => { vals[k] = e.target.value; updateCurlOnly(item); },
          });
        }
        const helpers = el('div', { class: 'control-helpers' });
        if (isIdem) {
          helpers.append(el('button', {
            type: 'button',
            class: 'btn sm',
            text: 'New key',
            onclick: () => { vals[k] = randomIdempotencyKey(); renderMain(); },
          }));
        }
        if (isIfMatch && isTargetedCmd) {
          helpers.append(el('button', {
            type: 'button',
            class: 'btn sm',
            text: 'Prepare (fetch ETag)',
            onclick: () => runPrepare(item),
          }));
        }
        list.append(
          el('div', { class: 'param-row' },
            el('div', {},
              el('div', { class: 'param-name' },
                el('span', { text: p.name }),
                el('span', { class: 'loc', text: p.in }),
                p.required ? el('span', { class: 'req', text: 'required' }) : null,
              ),
              el('div', { class: 'param-type', text: (s.type || 'string') + (s.format ? ' (' + s.format + ')' : '') + (s.default !== undefined ? ' · default ' + s.default : '') }),
              p.description ? el('div', { class: 'param-desc', text: p.description }) : null,
            ),
            el('div', { class: 'param-control' }, control, helpers.childNodes.length ? helpers : null),
          ),
        );
      }
      left.append(el('div', { class: 'section' }, el('h2', { class: 'section-title', text: 'Parameters' }), list));
    }

    if (item.op.requestBody) {
      const bodySchema = item.op.requestBody.content && item.op.requestBody.content['application/json'] && item.op.requestBody.content['application/json'].schema;
      left.append(
        el('div', { class: 'section' },
          el('div', { class: 'section-title' },
            el('span', { text: 'Request Body (application/json)' }),
            el('div', { class: 'control-helpers' },
              el('button', {
                type: 'button',
                class: 'btn sm',
                text: 'Format',
                onclick: () => {
                  try { state.bodies[item.key] = JSON.stringify(JSON.parse(state.bodies[item.key]), null, 2); renderMain(); } catch {}
                },
              }),
              el('button', {
                type: 'button',
                class: 'btn sm',
                text: 'Reset sample',
                onclick: () => { state.bodies[item.key] = JSON.stringify(sampleFromSchema(bodySchema) ?? {}, null, 2); renderMain(); },
              }),
            ),
          ),
          el('textarea', {
            class: 'field-textarea',
            spellcheck: 'false',
            oninput: (e) => { state.bodies[item.key] = e.target.value; updateCurlOnly(item); },
          }, state.bodies[item.key] || '{}'),
          bodySchema ? el('div', { style: 'margin-top:10px' }, renderSchemaTree(bodySchema)) : null,
        ),
      );
    }

    // Documented responses
    const respEntries = Object.entries(item.op.responses || {});
    if (respEntries.length) {
      const activeCode = state.respTabs[item.key] || respEntries[0][0];
      const tabs = el('div', { class: 'tabs' });
      for (const [code] of respEntries) {
        tabs.append(el('button', {
          type: 'button',
          class: 'tab' + (code === activeCode ? ' active' : ''),
          text: code,
          onclick: () => { state.respTabs[item.key] = code; renderMain(); },
        }));
      }
      const chosen = item.op.responses[activeCode] || {};
      const content = chosen.content || {};
      const media = Object.keys(content)[0];
      const schema = media ? content[media].schema : undefined;
      left.append(
        el('div', { class: 'section' },
          el('h2', { class: 'section-title', text: 'Documented Responses' }),
          tabs,
          chosen.description ? el('div', { class: 'param-desc', style: 'margin-bottom:8px', text: chosen.description + (media ? ' · ' + media : '') }) : null,
          schema ? renderSchemaTree(schema) : null,
        ),
      );
    }

    // Right column: Interactive Console
    const consoleBody = el('div', { class: 'console-body' });
    const curlPre = el('pre', { class: 'code-block', id: 'live-curl', text: curlSnippet(item) });
    consoleBody.append(
      el('div', { style: 'display:flex;justify-content:space-between;align-items:center' },
        el('span', { class: 'stat-label', text: 'cURL' }),
        el('button', {
          type: 'button',
          class: 'btn sm',
          text: 'Copy curl',
          onclick: (e) => {
            navigator.clipboard?.writeText(curlSnippet(item));
            e.target.textContent = 'Copied';
            setTimeout(() => { e.target.textContent = 'Copy curl'; }, 1200);
          },
        }),
      ),
      curlPre,
    );

    if (resp) {
      if (resp.loading) {
        consoleBody.append(el('div', { class: 'stat-label', text: 'Sending request…' }));
      } else if (resp.error) {
        consoleBody.append(el('div', { class: 'banner error', style: 'margin:0' }, el('p', { text: resp.error })));
      } else {
        const cls = resp.status >= 200 && resp.status < 300 ? 'ok' : resp.status >= 500 ? 'bad' : 'warn';
        const formatted = resp.parsed !== null ? JSON.stringify(resp.parsed, null, 2) : resp.text;
        const nextCursor = resp.parsed && typeof resp.parsed === 'object' && typeof resp.parsed.next === 'string' && resp.parsed.next;
        const pre = el('pre', { class: 'code-block' });
        if (resp.parsed !== null) pre.append(highlightJson(formatted));
        else pre.textContent = formatted || '(empty body)';
        consoleBody.append(
          el('div', { class: 'resp-meta' },
            el('span', { class: 'status-pill ' + cls, text: resp.status + ' ' + resp.statusText }),
            el('span', { class: 'badge', text: resp.elapsed + ' ms' }),
            el('span', { class: 'badge', text: resp.bytes + ' B' }),
            el('span', { class: 'spacer' }),
            nextCursor ? el('button', {
              type: 'button',
              class: 'btn sm primary',
              text: 'Next page →',
              onclick: () => {
                vals['query:cursor'] = nextCursor;
                runRequest(item);
              },
            }) : null,
            el('button', {
              type: 'button',
              class: 'btn sm',
              text: 'Copy',
              onclick: (e) => {
                navigator.clipboard?.writeText(formatted);
                e.target.textContent = 'Copied';
                setTimeout(() => { e.target.textContent = 'Copy'; }, 1200);
              },
            }),
          ),
          Object.keys(resp.headers || {}).length
            ? el('details', {},
                el('summary', { class: 'stat-label', style: 'cursor:pointer', text: 'Response headers (' + Object.keys(resp.headers).length + ')' }),
                el('div', { class: 'headers-box', style: 'margin-top:6px' },
                  ...Object.entries(resp.headers).map(([hk, hv]) => el('div', { text: hk + ': ' + hv })),
                ),
              )
            : null,
          pre,
        );
      }
    }

    const right = el('div', { class: 'console-box' },
      el('div', { class: 'console-head' },
        el('strong', { style: 'font-size:12.5px', text: 'Try Request' }),
        el('div', { class: 'control-helpers' },
          isTargetedCmd ? el('button', { type: 'button', class: 'btn sm', text: 'Prepare', onclick: () => runPrepare(item) }) : null,
          el('button', {
            type: 'button',
            class: 'btn sm primary',
            text: 'Send',
            disabled: Boolean(resp && resp.loading),
            onclick: () => runRequest(item),
          }),
        ),
      ),
      consoleBody,
    );

    const head = el('div', { class: 'op-head' },
      el('div', { class: 'op-title-row' },
        el('span', { class: 'method ' + item.method, text: item.method }),
        renderPathHighlighted(item.path),
      ),
      item.op.summary ? el('p', { class: 'op-summary', text: item.op.summary }) : null,
      item.op.description ? el('p', { class: 'param-desc', style: 'margin-top:6px', text: item.op.description }) : null,
      el('div', { class: 'op-meta' },
        item.op.operationId ? el('span', { class: 'badge', text: 'operationId: ' + item.op.operationId }) : null,
        item.op['x-mistri-source'] ? el('span', { class: 'badge', text: 'source: ' + item.op['x-mistri-source'] }) : null,
        item.op['x-mistri-door'] ? el('span', { class: 'badge warn', text: 'door: ' + item.op['x-mistri-door'] }) : null,
        item.op['x-mistri-read-audit'] ? el('span', { class: 'badge warn', text: 'read-audited' }) : null,
      ),
    );

    return el('div', {}, head, el('div', { class: 'op-grid' }, left, right));
  }

  function renderSchemaPage(name) {
    const schema = state.spec && state.spec.components && state.spec.components.schemas && state.spec.components.schemas[name];
    if (!schema) return el('div', { class: 'banner error' }, el('p', { text: 'Schema not found: ' + name }));
    const raw = JSON.stringify(schema, null, 2);
    const pre = el('pre', { class: 'code-block' });
    pre.append(highlightJson(raw));
    return el('div', {},
      el('div', { class: 'op-head' },
        el('div', { class: 'op-title-row' },
          el('span', { class: 'method SCHEMA', text: '{}' }),
          el('span', { class: 'op-path', text: name }),
        ),
      ),
      el('div', { class: 'section' }, el('h2', { class: 'section-title', text: 'Structure' }), renderSchemaTree(schema)),
      el('div', { class: 'section' }, el('h2', { class: 'section-title', text: 'JSON Schema' }), pre),
    );
  }

  function updateCurlOnly(item) {
    const node = $('live-curl');
    if (node) node.textContent = curlSnippet(item);
  }

  function renderMain() {
    const main = $('main');
    main.innerHTML = '';
    if (state.selection.kind === 'op' && state.spec) {
      const item = extractOperations(state.spec).find((o) => o.key === state.selection.key);
      if (item) { main.append(renderOperation(item)); return; }
    }
    if (state.selection.kind === 'schema' && state.spec) {
      main.append(renderSchemaPage(state.selection.name));
      return;
    }
    main.append(renderOverview());
  }

  function render() {
    $('auth-dot').className = 'auth-dot' + (state.token ? ' on' : '');
    renderNav();
    renderMain();
  }

  async function loadSpec() {
    if (!cfg.publicSpec && !state.token) {
      state.spec = null;
      state.error = null;
      render();
      return;
    }
    state.loading = true;
    state.error = null;
    render();
    try {
      const res = await fetch(cfg.apiBase + '/$openapi', { headers: authHeaders(), credentials: 'omit' });
      if (!res.ok) {
        const text = await res.text();
        let detail = 'HTTP ' + res.status;
        try {
          const j = JSON.parse(text);
          detail = (j.error && j.error.code) || j.code || j.title || detail;
        } catch {}
        throw new Error('Could not load /$openapi (' + res.status + ': ' + detail + ').');
      }
      state.spec = await res.json();
      state.error = null;
      if (state.selection.kind === 'op') {
        const stillThere = extractOperations(state.spec).some((o) => o.key === state.selection.key);
        if (!stillThere) state.selection = { kind: 'overview' };
      }
    } catch (err) {
      state.spec = null;
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function downloadSpec(format) {
    const suffix = format === 'yaml' ? '/$openapi.yaml' : '/$openapi';
    const ext = format === 'yaml' ? 'yaml' : 'json';
    const mime = format === 'yaml' ? 'application/yaml' : 'application/json';
    try {
      const res = await fetch(cfg.apiBase + suffix, { headers: authHeaders(), credentials: 'omit' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await res.text();
      const blob = new Blob([text], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = cfg.appId + '-v' + cfg.version + '.openapi.' + ext;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      state.error = 'Download failed: ' + (err instanceof Error ? err.message : String(err));
      renderMain();
    }
  }

  $('copy-base').addEventListener('click', (e) => {
    navigator.clipboard?.writeText(fullBase());
    const orig = e.target.textContent;
    e.target.textContent = 'Copied base URL';
    setTimeout(() => { e.target.textContent = orig; }, 1200);
  });
  $('toggle-token').addEventListener('click', (e) => {
    const inp = $('token-input');
    const showing = inp.type === 'text';
    inp.type = showing ? 'password' : 'text';
    e.target.textContent = showing ? 'Show' : 'Hide';
  });
  $('apply-token').addEventListener('click', () => {
    state.token = $('token-input').value.trim();
    loadSpec();
  });
  $('token-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      state.token = $('token-input').value.trim();
      loadSpec();
    }
  });
  $('clear-token').addEventListener('click', () => {
    $('token-input').value = '';
    state.token = '';
    loadSpec();
  });
  $('search-input').addEventListener('input', (e) => {
    state.filter = e.target.value;
    renderNav();
  });
  $('dl-json').addEventListener('click', () => downloadSpec('json'));
  $('dl-yaml').addEventListener('click', () => downloadSpec('yaml'));
  $('theme-btn').addEventListener('click', () => {
    const root = document.documentElement;
    const current = root.getAttribute('data-theme');
    const prefersDark = matchMedia('(prefers-color-scheme: dark)').matches;
    const next = current ? (current === 'dark' ? 'light' : 'dark') : (prefersDark ? 'light' : 'dark');
    root.setAttribute('data-theme', next);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
      e.preventDefault();
      $('search-input').focus();
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && state.selection.kind === 'op' && state.spec) {
      const item = extractOperations(state.spec).find((o) => o.key === state.selection.key);
      if (item) runRequest(item);
    }
  });

  loadSpec();
})();
</script>
</body>
</html>
`;
}

const explorerCache = new Map<string, Readonly<{ html: string; csp: string }>>();
const MAX_EXPLORER_CACHE = 32;

function explorerPolicy(html: string): string {
  const hashes: string[] = [];
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=/i.test(attributes) || /\btype\s*=\s*"application\/(?:ld\+)?json"/i.test(attributes)) continue;
    hashes.push(`'sha256-${createHash('sha256').update(body, 'utf8').digest('base64')}'`);
  }
  return [
    "default-src 'none'",
    `script-src ${hashes.length ? hashes.join(' ') : "'none'"}`,
    "style-src 'unsafe-inline'",
    "img-src 'none'",
    "font-src 'none'",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

function cachedExplorer(options: ApiExplorerOptions): Readonly<{ html: string; csp: string }> {
  const key = JSON.stringify([options.appId, options.appName, options.version, options.publicSpec, options.basePath ?? '']);
  const hit = explorerCache.get(key);
  if (hit) return hit;
  const html = renderApiExplorerHtml(options);
  const entry = Object.freeze({ html, csp: explorerPolicy(html) });
  if (explorerCache.size >= MAX_EXPLORER_CACHE) {
    const oldest = explorerCache.keys().next().value;
    if (oldest !== undefined) explorerCache.delete(oldest);
  }
  explorerCache.set(key, entry);
  return entry;
}

/** Write the API Explorer HTML response with strict CSP and cache headers. */
export function sendApiExplorer(req: IncomingMessage, res: ServerResponse, options: ApiExplorerOptions): void {
  if (res.destroyed || res.writableEnded) return;
  const { html, csp } = cachedExplorer(options);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': csp,
    'referrer-policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}
