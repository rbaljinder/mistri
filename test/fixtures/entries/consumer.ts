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
import * as mistriViewsKanban from '@mistriwork/mistri/views/kanban';
import * as mistriViewsDataTable from '@mistriwork/mistri/views/data-table';
import * as mistriViewsCalendar from '@mistriwork/mistri/views/calendar';
import * as mistriViewsGantt from '@mistriwork/mistri/views/gantt';
import * as mistriViewsTree from '@mistriwork/mistri/views/tree';
import * as mistriViewsCardGrid from '@mistriwork/mistri/views/card-grid';
import * as mistriViewsSplit from '@mistriwork/mistri/views/split';
import * as mistriViewsReviewQueue from '@mistriwork/mistri/views/review-queue';
import * as mistriViewsActivityTimeline from '@mistriwork/mistri/views/activity-timeline';
import * as mistriViewsAiAssistant from '@mistriwork/mistri/views/ai-assistant';
import * as mistriViewsCsvImport from '@mistriwork/mistri/views/csv-import';
import * as engine from '@mistriwork/engine';
import * as engineHost from '@mistriwork/engine/host';
import * as kit from '@mistriwork/kit';
import * as kitEditor from '@mistriwork/kit/editor.js';
import * as kitRichText from '@mistriwork/kit/rich-text.js';
import * as kitCollab from '@mistriwork/kit/collab.js';
import * as kitVite from '@mistriwork/kit/vite';
import * as ui from '@mistriwork/ui';
import * as cloudflare from '@mistriwork/cloudflare';
import * as cloudflareHostCertificates from '@mistriwork/cloudflare/host-certificates';
import * as cloudflareWorkerStorage from '@mistriwork/cloudflare/worker-storage';
import * as searchSqlite from '@mistriwork/search-sqlite';
import * as searchPostgres from '@mistriwork/search-postgres';
import * as searchTypesense from '@mistriwork/search-typesense';
import * as challengeTurnstile from '@mistriwork/challenge-turnstile';
import * as acp from '@mistriwork/acp';
import * as acpClient from '@mistriwork/acp/client';
import * as agentUi from '@mistriwork/agent-ui';
import * as agentUiActivity from '@mistriwork/agent-ui/activity';
import * as agentUiAgentDag from '@mistriwork/agent-ui/agent-dag';
import * as agentUiArtifacts from '@mistriwork/agent-ui/artifacts';
import * as agentUiBudgetMeter from '@mistriwork/agent-ui/budget-meter';
import * as agentUiComposer from '@mistriwork/agent-ui/composer';
import * as agentUiContextPicker from '@mistriwork/agent-ui/context-picker';
import * as agentUiDagCore from '@mistriwork/agent-ui/dag-core';
import * as agentUiDiff from '@mistriwork/agent-ui/diff';
import * as agentUiDiffParser from '@mistriwork/agent-ui/diff-parser';
import * as agentUiFileTree from '@mistriwork/agent-ui/file-tree';
import * as agentUiOrchestrator from '@mistriwork/agent-ui/orchestrator';
import * as agentUiPierre from '@mistriwork/agent-ui/pierre';
import * as agentUiSessionControls from '@mistriwork/agent-ui/session-controls';
import * as agentUiShell from '@mistriwork/agent-ui/shell';
import * as agentUiStreamBridge from '@mistriwork/agent-ui/stream-bridge';
import * as agentUiStreamingMarkdown from '@mistriwork/agent-ui/streaming-markdown';
import * as agentUiSurfaces from '@mistriwork/agent-ui/surfaces';
import * as agentUiThread from '@mistriwork/agent-ui/thread';
import * as agentUiTools from '@mistriwork/agent-ui/tools';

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
  '@mistriwork/mistri/views/kanban': some<keyof typeof mistriViewsKanban>(true),
  '@mistriwork/mistri/views/data-table': some<keyof typeof mistriViewsDataTable>(true),
  '@mistriwork/mistri/views/calendar': some<keyof typeof mistriViewsCalendar>(true),
  '@mistriwork/mistri/views/gantt': some<keyof typeof mistriViewsGantt>(true),
  '@mistriwork/mistri/views/tree': some<keyof typeof mistriViewsTree>(true),
  '@mistriwork/mistri/views/card-grid': some<keyof typeof mistriViewsCardGrid>(true),
  '@mistriwork/mistri/views/split': some<keyof typeof mistriViewsSplit>(true),
  '@mistriwork/mistri/views/review-queue': some<keyof typeof mistriViewsReviewQueue>(true),
  '@mistriwork/mistri/views/activity-timeline': some<keyof typeof mistriViewsActivityTimeline>(true),
  '@mistriwork/mistri/views/ai-assistant': some<keyof typeof mistriViewsAiAssistant>(true),
  '@mistriwork/mistri/views/csv-import': some<keyof typeof mistriViewsCsvImport>(true),
  '@mistriwork/engine': some<keyof typeof engine>(true),
  '@mistriwork/engine/host': some<keyof typeof engineHost>(true),
  '@mistriwork/kit': some<keyof typeof kit>(true),
  '@mistriwork/kit/editor.js': some<keyof typeof kitEditor>(true),
  '@mistriwork/kit/rich-text.js': some<keyof typeof kitRichText>(true),
  '@mistriwork/kit/collab.js': some<keyof typeof kitCollab>(true),
  '@mistriwork/kit/vite': some<keyof typeof kitVite>(true),
  '@mistriwork/ui': some<keyof typeof ui>(true),
  '@mistriwork/cloudflare': some<keyof typeof cloudflare>(true),
  '@mistriwork/cloudflare/host-certificates': some<keyof typeof cloudflareHostCertificates>(true),
  '@mistriwork/cloudflare/worker-storage': some<keyof typeof cloudflareWorkerStorage>(true),
  '@mistriwork/search-sqlite': some<keyof typeof searchSqlite>(true),
  '@mistriwork/search-postgres': some<keyof typeof searchPostgres>(true),
  '@mistriwork/search-typesense': some<keyof typeof searchTypesense>(true),
  '@mistriwork/challenge-turnstile': some<keyof typeof challengeTurnstile>(true),
  '@mistriwork/acp': some<keyof typeof acp>(true),
  '@mistriwork/acp/client': some<keyof typeof acpClient>(true),
  '@mistriwork/agent-ui': some<keyof typeof agentUi>(true),
  '@mistriwork/agent-ui/activity': some<keyof typeof agentUiActivity>(true),
  '@mistriwork/agent-ui/agent-dag': some<keyof typeof agentUiAgentDag>(true),
  '@mistriwork/agent-ui/artifacts': some<keyof typeof agentUiArtifacts>(true),
  '@mistriwork/agent-ui/budget-meter': some<keyof typeof agentUiBudgetMeter>(true),
  '@mistriwork/agent-ui/composer': some<keyof typeof agentUiComposer>(true),
  '@mistriwork/agent-ui/context-picker': some<keyof typeof agentUiContextPicker>(true),
  '@mistriwork/agent-ui/dag-core': some<keyof typeof agentUiDagCore>(true),
  '@mistriwork/agent-ui/diff': some<keyof typeof agentUiDiff>(true),
  '@mistriwork/agent-ui/diff-parser': some<keyof typeof agentUiDiffParser>(true),
  '@mistriwork/agent-ui/file-tree': some<keyof typeof agentUiFileTree>(true),
  '@mistriwork/agent-ui/orchestrator': some<keyof typeof agentUiOrchestrator>(true),
  '@mistriwork/agent-ui/pierre': some<keyof typeof agentUiPierre>(true),
  '@mistriwork/agent-ui/session-controls': some<keyof typeof agentUiSessionControls>(true),
  '@mistriwork/agent-ui/shell': some<keyof typeof agentUiShell>(true),
  '@mistriwork/agent-ui/stream-bridge': some<keyof typeof agentUiStreamBridge>(true),
  '@mistriwork/agent-ui/streaming-markdown': some<keyof typeof agentUiStreamingMarkdown>(true),
  '@mistriwork/agent-ui/surfaces': some<keyof typeof agentUiSurfaces>(true),
  '@mistriwork/agent-ui/thread': some<keyof typeof agentUiThread>(true),
  '@mistriwork/agent-ui/tools': some<keyof typeof agentUiTools>(true),
};
