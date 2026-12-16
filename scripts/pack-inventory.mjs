/** Validate the npm pack report against the manifests an install will see, including
 * nested conditions and schema patterns. The install proof separately imports the modules. */
import { targetsOf } from './export-types.mjs';

function ships(files, target) {
  const path = target.replace(/^\.\//, '');
  if (!path.includes('*')) return files.has(path);
  // A wildcard export must at least resolve to a real file in the package.
  const [prefix, suffix] = path.split('*');
  return [...files].some((name) => name.startsWith(prefix) && name.endsWith(suffix) && name.length > prefix.length + suffix.length);
}

export function packProblems(manifests, reports) {
  const expected = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  const seen = new Set();
  const problems = [];
  for (const report of reports) {
    const { name, version } = report;
    if (seen.has(name)) problems.push(`duplicate tarball for ${name}`);
    seen.add(name);
    const manifest = expected.get(name);
    if (!manifest) {
      problems.push(`unexpected tarball for ${name}`);
      continue;
    }
    if (version !== manifest.version) problems.push(`${name} tarball version ${version} differs from ${manifest.version}`);
    const files = new Set(report.files.map((entry) => entry.path));
    const check = (key, target) => {
      if (!ships(files, target)) problems.push(`${name} ${key} points to missing ${target}`);
    };
    for (const [condition, target] of targetsOf(manifest.exports)) check(`exports[${condition}]`, target);
    for (const [command, target] of targetsOf(manifest.bin)) check(`bin[${command}]`, target);
    for (const field of ['main', 'types', 'typings']) if (manifest[field]) check(field, manifest[field]);
  }
  for (const name of expected.keys()) if (!seen.has(name)) problems.push(`no tarball for ${name}`);
  return problems;
}
