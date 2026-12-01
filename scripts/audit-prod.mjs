// The production audit: `npm audit --omit=dev`, failing on any high or
// critical advisory except the few listed here. An entry belongs here only
// when no fixed version exists and the advisory cannot be reached through
// mistri; each says why, and goes when its fix lands.
import { execFileSync } from 'node:child_process';

const ALLOWED = new Map([
  // Keep empty unless an unpatched high/critical advisory exists that cannot be reached through mistri.
]);

let raw;
try {
  raw = execFileSync('npm', ['audit', '--omit=dev', '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 });
} catch (error) {
  // npm audit exits non-zero whenever it finds anything; the report is still on stdout.
  raw = error.stdout;
  if (!raw) throw error;
}
const report = JSON.parse(raw);
const failing = [];
const matchedAllowed = new Set();
for (const [name, vuln] of Object.entries(report.vulnerabilities ?? {})) {
  if (vuln.severity !== 'high' && vuln.severity !== 'critical') continue;
  // An entry whose `via` is only package names inherits its severity from
  // those packages; judge it by the advisories it carries itself.
  const own = vuln.via.filter((v) => typeof v === 'object');
  const ids = own.filter((v) => v.severity === 'high' || v.severity === 'critical').map((v) => v.url?.split('/').pop() ?? String(v.source));
  const unallowed = [];
  for (const id of ids) {
    if (ALLOWED.has(id) && ALLOWED.get(id) === name) matchedAllowed.add(id);
    else unallowed.push(id);
  }
  if (unallowed.length) failing.push(`${name} (${vuln.severity}): ${unallowed.join(', ')}`);
}
const stale = [...ALLOWED.keys()].filter((id) => !matchedAllowed.has(id));
for (const id of matchedAllowed) console.log(`audit: allowed ${id} (see scripts/audit-prod.mjs)`);
if (stale.length) {
  console.error(`audit: stale allowlist entries no longer reported by npm audit: ${stale.join(', ')}`);
  process.exit(1);
}
if (failing.length) {
  console.error(`audit: ${failing.length} package(s) with a high or critical advisory:\n  ${failing.join('\n  ')}`);
  process.exit(1);
}
console.log('audit: no high or critical advisory outside the allowlist');
