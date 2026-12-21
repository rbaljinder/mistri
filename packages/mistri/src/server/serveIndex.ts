#!/usr/bin/env node
/**
 * The slim production server entry (`mistri-serve`): serves a built (or source) Mistri App
 * without pulling in CLI-only commands (`check`, `build`, `grade`, `shot`, `scaffold`, `deploy`,
 * `upgrade`, `eval`, etc.).
 *
 * Targeted by `mistri build --dockerfile --runtime bun-aot` so `bun compile` compiles only the
 * HTTP runtime graph instead of the full CLI.
 */
import { runBin } from '@mistriwork/engine/server/cli/bin.js';

runBin(import.meta.url, () => import('./cli/serveMain.js'));
