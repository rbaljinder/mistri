/**
 * `mistri completion <bash|zsh|fish>`: emit shell completion scripts listing
 * all Mistri top-level commands, common subcommands, and flags.
 */

const DEFAULT_TOP_LEVEL_COMMANDS: readonly string[] = [
  'agent',
  'analytics',
  'api',
  'api-token',
  'audit',
  'build',
  'check',
  'completion',
  'data',
  'decide',
  'deploy',
  'dev',
  'diff',
  'doctor',
  'docs',
  'experiments',
  'explain',
  'flags',
  'flows',
  'grade',
  'init',
  'jobs',
  'mail-dns',
  'mcp',
  'messages',
  'migrate',
  'observe',
  'perf',
  'add',
  'plan',
  'policy',
  'schema',
  'secrets',
  'seed',
  'shard',
  'mail',
  'simulate',
  'suite',
  'tenant',
  'test',
  'theme',
  'virtual',
];

const SUPPORTED_SHELLS = ['bash', 'zsh', 'fish'] as const;
type CompletionShell = (typeof SUPPORTED_SHELLS)[number];

const USAGE = 'mistri completion <bash|zsh|fish>';

const SUBCOMMAND_VERBS: Readonly<Record<string, readonly string[]>> = {
  agent: ['init', 'status'],
  api: ['client', 'init'],
  audit: ['reads'],
  completion: ['bash', 'zsh', 'fish'],
  data: ['copy'],
  decide: ['eval'],
  deploy: ['init', 'status', 'verify', 'rollback', 'logs'],
  flows: ['start'],
  jobs: ['run'],
  mcp: ['config', 'inspect'],
  add: ['auth', 'approvals', 'notifications'],
  messages: ['extract'],
  migrate: ['new', 'status', 'up', 'validate', 'baseline', 'repair', 'diff', 'check', 'squash', 'files', 'stores', 'backstop'],
  policy: ['explain'],
  secrets: ['rotate'],
  shard: ['provision', 'status', 'rebalance-plan'],
  tenant: ['init', 'grant', 'brand', 'clone', 'import', 'clock'],
  test: ['init', 'run'],
  theme: ['show'],
};

const COMMON_FLAGS: readonly string[] = [
  '--app',
  '--config',
  '--db',
  '--port',
  '--host',
  '--commands',
  '--jobs',
  '--policy',
  '--help',
  '--version',
  '--json',
  '--brief',
  '--watch',
  '--design',
  '--fix',
  '--defaults',
  '--routes',
  '--warnings',
  '--max-warnings',
  '--baseline',
  '--update-baseline',
  '--security',
  '--indexes',
  '--pending',
  '--deploy',
  '--target',
  '--as',
  '--budget',
  '--filter',
  '--pattern',
  '--against',
  '--against-dir',
  '--names-only',
  '--dir',
  '--tool',
  '--client',
  '--mode',
  '--force',
  '--url',
  '--header',
  '--from',
  '--to',
  '--truncate',
  '--schema-file',
  '--dev-url',
  '--no-config',
  '--no-live',
  '--db-latency',
  '--as-of',
  '--workers',
  '--replicas',
];

/** All top-level Mistri CLI commands (subcommand table + main-handled `dev` and `schema`). */
function mistriTopLevelCommands(commandNames: readonly string[] = DEFAULT_TOP_LEVEL_COMMANDS): string[] {
  return [...new Set([...commandNames, 'dev', 'schema'])].sort();
}

function generateBash(commands: readonly string[]): string {
  const cmdList = commands.join(' ');
  const flagList = COMMON_FLAGS.join(' ');
  const subCases = Object.entries(SUBCOMMAND_VERBS)
    .map(
      ([cmd, verbs]) =>
        `    ${cmd})\n      if [[ $COMP_CWORD -eq 2 ]]; then\n        COMPREPLY=( $(compgen -W "${verbs.join(' ')}" -- "$cur") )\n        return 0\n      fi\n      ;;`,
    )
    .join('\n');

  return `# bash completion for mistri
# Load with: eval "$(mistri completion bash)"
_mistri_completions() {
  local cur prev cmd
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  cmd="\${COMP_WORDS[1]}"

  if [[ $COMP_CWORD -eq 1 ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "${flagList}" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "${cmdList}" -- "$cur") )
    fi
    return 0
  fi

  case "$cmd" in
${subCases}
  esac

  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "${flagList}" -- "$cur") )
    return 0
  fi
}

complete -o default -F _mistri_completions mistri
`;
}

function generateZsh(commands: readonly string[]): string {
  const cmdEntries = commands.map((cmd) => `    '${cmd}'`).join('\n');
  const flagEntries = COMMON_FLAGS.map((flag) => `    '${flag}'`).join('\n');
  const subCases = Object.entries(SUBCOMMAND_VERBS)
    .map(([cmd, verbs]) => `        ${cmd})\n          _values 'subcommand' ${verbs.map((v) => `'${v}'`).join(' ')}\n          ;;`)
    .join('\n');

  return `#compdef mistri
# zsh completion for mistri
# Load with: eval "$(mistri completion zsh)"
_mistri() {
  local -a commands flags
  commands=(
${cmdEntries}
  )
  flags=(
${flagEntries}
  )

  if (( CURRENT == 2 )); then
    if [[ "$words[CURRENT]" == -* ]]; then
      _describe 'flag' flags
    else
      _describe 'command' commands
    fi
    return
  fi

  if (( CURRENT == 3 )) && [[ "$words[CURRENT]" != -* ]]; then
    case "$words[2]" in
${subCases}
    esac
    return
  fi

  if [[ "$words[CURRENT]" == -* ]]; then
    _describe 'flag' flags
  else
    _files
  fi
}

compdef _mistri mistri
`;
}

function generateFish(commands: readonly string[]): string {
  const lines: string[] = [
    '# fish completion for mistri',
    '# Load with: mistri completion fish | source',
    'complete -c mistri -f',
    '',
    '# Top-level commands',
  ];
  for (const cmd of commands) {
    lines.push(`complete -c mistri -n "__fish_use_subcommand" -a "${cmd}"`);
  }
  lines.push('', '# Subcommands');
  for (const [cmd, verbs] of Object.entries(SUBCOMMAND_VERBS)) {
    lines.push(`complete -c mistri -n "__fish_seen_subcommand_from ${cmd}" -a "${verbs.join(' ')}"`);
  }
  lines.push('', '# Common flags');
  for (const flag of COMMON_FLAGS) {
    const bare = flag.replace(/^--/, '');
    lines.push(`complete -c mistri -l "${bare}"`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Generate a shell completion script for bash, zsh, or fish. */
function generateCompletionScript(shell: CompletionShell, commandNames?: readonly string[]): string {
  const commands = mistriTopLevelCommands(commandNames);
  if (shell === 'bash') return generateBash(commands);
  if (shell === 'zsh') return generateZsh(commands);
  return generateFish(commands);
}

export async function runCompletionCommand(
  argv: readonly string[],
  write: (text: string) => void = (text) => process.stdout.write(text),
  err: (text: string) => void = (text) => process.stderr.write(text),
  commandNames?: readonly string[],
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    write(
      `${USAGE}\n\nGenerate shell completion scripts for bash, zsh, or fish.\n` +
        '  bash: eval "$(mistri completion bash)"\n' +
        '  zsh:  eval "$(mistri completion zsh)"\n' +
        '  fish: mistri completion fish | source\n',
    );
    return 0;
  }
  const shell = argv[0];
  if (!shell || argv.length !== 1 || !(SUPPORTED_SHELLS as readonly string[]).includes(shell)) {
    err(`mistri completion: expected one of ${SUPPORTED_SHELLS.join(', ')}.\n${USAGE}\n`);
    return 2;
  }
  write(generateCompletionScript(shell as CompletionShell, commandNames));
  return 0;
}
