/** Route help, grants and configuration errors before loading the suite server. */
const SUITE_USAGE = 'mistri suite <suite.json>';

export async function runSuiteCommand(args: string[]): Promise<void> {
  if (args[0] === 'grant' || args[0] === 'revoke') return (await import('./suiteGrant.js')).runSuiteGrantCommand(args);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(
      `${SUITE_USAGE}\nServe a local suite with per-App authorization.\nUse suite grant|revoke <suite.json> --app <id> --subject <id> --revision <number> [--roles <roles>] [--actor <name>] for explicit operator grants. See the suites guide.`,
    );
    return;
  }
  if (args.length !== 1 || args[0].startsWith('-')) throw new Error(`Expected ${SUITE_USAGE}`);
  const { readSuiteForStartup } = await import('./suiteConfig.js');
  const config = await readSuiteForStartup(args[0], process.env);
  const { serveConfiguredSuite } = await import('./suiteCommand.js');
  await serveConfiguredSuite(args[0], config);
}
