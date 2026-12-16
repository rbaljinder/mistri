/** Convert App check findings into SARIF 2.1.0 results with source locations and rule metadata. */
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CheckProblem } from './checkProblems.js';
import { CHECK_EXIT, type CheckReport } from './checkReport.js';

/** Check locations are relative to the invoking directory, not the App directory. */
function artifactUri(file: string): string {
  const path = relative(process.cwd(), resolve(file));
  if (isAbsolute(path)) return pathToFileURL(file).href;
  return path.split(sep).map(encodeURIComponent).join('/');
}

function location({ file, line, column }: CheckProblem) {
  if (!file) return {};
  const region = line && line > 0 ? { startLine: line, ...(column && column > 0 ? { startColumn: column } : {}) } : undefined;
  return { locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(file) }, region } }] };
}

/** Keep the same problem order and codes as --json. No source edits are inferred from prose fixes. */
export function checkSarif(report: Pick<CheckReport, 'problems' | 'exit'>) {
  const rules = new Map<string, { id: string; helpUri: string }>();
  const results = report.problems.map((problem) => {
    const { code, severity, message, step, path, fix } = problem;
    if (!rules.has(code)) rules.set(code, { id: code, helpUri: problem.docs });
    // Braces in SARIF message strings would otherwise be interpreted as argument placeholders.
    const text = (fix ? message + '\n' + fix : message).replace(/[{}]/g, (brace) => brace + brace);
    return {
      ruleId: code,
      level: severity === 'info' ? 'note' : severity,
      message: { text },
      ...location(problem),
      properties: { step, path, fix, promise: problem.promise },
    };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: { driver: { name: 'mistri check', rules: [...rules.values()] } },
        columnKind: 'utf16CodeUnits',
        invocations: [{ exitCode: report.exit, executionSuccessful: report.exit !== CHECK_EXIT.couldNotCheck }],
        results,
      },
    ],
  };
}
