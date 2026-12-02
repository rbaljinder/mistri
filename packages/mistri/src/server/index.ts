#!/usr/bin/env node
/**
 * The `mistri` binary: the App framework's command line (cli/mistriMain.ts) — serve an App, `dev`, `check`,
 * `build`, `migrate` and the rest. Browsing a database with no App is the database browser's, `tablewalk`, and this
 * binary refuses that start by its name.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runBin } from '@mistriwork/engine/server/cli/bin.js';

const BUNDLE = new URL('./cli/bundle/mistriMain.mjs', import.meta.url);
const BUNDLE_SPEC = './cli/bundle/mistriMain.mjs';
runBin(import.meta.url, () =>
  import.meta.url.endsWith('.js') && existsSync(fileURLToPath(BUNDLE)) ? import(BUNDLE_SPEC) : import('./cli/mistriMain.js'),
);
