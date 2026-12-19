/**
 * Inline stylesheet for the self-hosted OpenAPI 3.1 Explorer (`apiExplorer.ts`).
 */
export const API_EXPLORER_STYLES = `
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
`;
