/*
 * The package entry points as a consumer outside the tree would import them (scripts/boundary/entries.json): each
 * name through its workspace link under node_modules, read by the root `tsc --noEmit`: each exports something. test/repo/entries.test.ts
 * holds this file to the table, so a new entry is a line here.
 */
import * as mistriApp from '@mistriwork/mistri/app';
import * as mistriAgents from '@mistriwork/mistri/agents';
import * as mistriMcp from '@mistriwork/mistri/mcp';
import * as mistriPage from '@mistriwork/mistri/page';
import * as mistriUi from '@mistriwork/mistri/ui';
import * as mistriUiTesting from '@mistriwork/mistri/ui/testing';
import * as mistriCommands from '@mistriwork/mistri/commands';
import * as mistriPolicy from '@mistriwork/mistri/policy';
import * as mistriJobs from '@mistriwork/mistri/jobs';
import * as mistriWorkflows from '@mistriwork/mistri/workflows';
import * as mistriHandler from '@mistriwork/mistri/handler';
import * as mistriReact from '@mistriwork/mistri/react';
import * as mistriReactNext from '@mistriwork/mistri/react/next';
import * as mistriReactReactRouter from '@mistriwork/mistri/react/react-router';
import * as mistriReactTanstackRouter from '@mistriwork/mistri/react/tanstack-router';
import * as mistriReactHeadless from '@mistriwork/mistri/react/headless';
import * as mistriTesting from '@mistriwork/mistri/testing';
import * as mistriMaintenance from '@mistriwork/mistri/maintenance';
import * as mistriOpenfeature from '@mistriwork/mistri/openfeature';
import * as mistriIntegration from '@mistriwork/mistri/integration';
import * as mistriSearch from '@mistriwork/mistri/search';
import * as mistriBehaviors from '@mistriwork/mistri/behaviors';
import * as mistriCharts from '@mistriwork/mistri/charts';
import * as mistriPrimitives from '@mistriwork/mistri/primitives';
import * as mistriViews from '@mistriwork/mistri/views';
import * as engine from '@mistriwork/engine';
import * as engineHost from '@mistriwork/engine/host';
import * as kit from '@mistriwork/kit';
import * as kitVite from '@mistriwork/kit/vite';
import * as ui from '@mistriwork/ui';
import * as cloudflare from '@mistriwork/cloudflare';
import * as cloudflareHostCertificates from '@mistriwork/cloudflare/host-certificates';
import * as searchSqlite from '@mistriwork/search-sqlite';
import * as searchPostgres from '@mistriwork/search-postgres';
import * as searchTypesense from '@mistriwork/search-typesense';
import * as challengeTurnstile from '@mistriwork/challenge-turnstile';
import * as acp from '@mistriwork/acp';
import * as acpClient from '@mistriwork/acp/client';
import * as agentUi from '@mistriwork/agent-ui';
import * as agentUiPierre from '@mistriwork/agent-ui/pierre';

/** Compiles only when the module exports at least one value. */
const some = <A>(any: [A] extends [never] ? false : true) => any;

export const entries = {
  '@mistriwork/mistri/app': some<keyof typeof mistriApp>(true),
  '@mistriwork/mistri/agents': some<keyof typeof mistriAgents>(true),
  '@mistriwork/mistri/mcp': some<keyof typeof mistriMcp>(true),
  '@mistriwork/mistri/page': some<keyof typeof mistriPage>(true),
  '@mistriwork/mistri/ui': some<keyof typeof mistriUi>(true),
  '@mistriwork/mistri/ui/testing': some<keyof typeof mistriUiTesting>(true),
  '@mistriwork/mistri/commands': some<keyof typeof mistriCommands>(true),
  '@mistriwork/mistri/policy': some<keyof typeof mistriPolicy>(true),
  '@mistriwork/mistri/jobs': some<keyof typeof mistriJobs>(true),
  '@mistriwork/mistri/workflows': some<keyof typeof mistriWorkflows>(true),
  '@mistriwork/mistri/handler': some<keyof typeof mistriHandler>(true),
  '@mistriwork/mistri/react': some<keyof typeof mistriReact>(true),
  '@mistriwork/mistri/react/next': some<keyof typeof mistriReactNext>(true),
  '@mistriwork/mistri/react/react-router': some<keyof typeof mistriReactReactRouter>(true),
  '@mistriwork/mistri/react/tanstack-router': some<keyof typeof mistriReactTanstackRouter>(true),
  '@mistriwork/mistri/react/headless': some<keyof typeof mistriReactHeadless>(true),
  '@mistriwork/mistri/testing': some<keyof typeof mistriTesting>(true),
  '@mistriwork/mistri/maintenance': some<keyof typeof mistriMaintenance>(true),
  '@mistriwork/mistri/openfeature': some<keyof typeof mistriOpenfeature>(true),
  '@mistriwork/mistri/integration': some<keyof typeof mistriIntegration>(true),
  '@mistriwork/mistri/search': some<keyof typeof mistriSearch>(true),
  '@mistriwork/mistri/behaviors': some<keyof typeof mistriBehaviors>(true),
  '@mistriwork/mistri/charts': some<keyof typeof mistriCharts>(true),
  '@mistriwork/mistri/primitives': some<keyof typeof mistriPrimitives>(true),
  '@mistriwork/mistri/views': some<keyof typeof mistriViews>(true),
  '@mistriwork/engine': some<keyof typeof engine>(true),
  '@mistriwork/engine/host': some<keyof typeof engineHost>(true),
  '@mistriwork/kit': some<keyof typeof kit>(true),
  '@mistriwork/kit/vite': some<keyof typeof kitVite>(true),
  '@mistriwork/ui': some<keyof typeof ui>(true),
  '@mistriwork/cloudflare': some<keyof typeof cloudflare>(true),
  '@mistriwork/cloudflare/host-certificates': some<keyof typeof cloudflareHostCertificates>(true),
  '@mistriwork/search-sqlite': some<keyof typeof searchSqlite>(true),
  '@mistriwork/search-postgres': some<keyof typeof searchPostgres>(true),
  '@mistriwork/search-typesense': some<keyof typeof searchTypesense>(true),
  '@mistriwork/challenge-turnstile': some<keyof typeof challengeTurnstile>(true),
  '@mistriwork/acp': some<keyof typeof acp>(true),
  '@mistriwork/acp/client': some<keyof typeof acpClient>(true),
  '@mistriwork/agent-ui': some<keyof typeof agentUi>(true),
  '@mistriwork/agent-ui/pierre': some<keyof typeof agentUiPierre>(true),
};
