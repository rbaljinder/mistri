# `@mistriwork/agent-ui`

Opt-in React workbench primitives for coding-agent and AI IDE Apps built on Mistri:

- **`<AgentThread>`**: chronological conversation stream with fenced code blocks, collapsible reasoning traces, tool-call status pills, and interactive approval cards.
- **`<AgentComposer>`**: docked prompt composer with accessible hidden-label textarea, Cmd/Ctrl+Enter submit, model/mode slot area, and optional Stop action.
- **`<DiffView>`**: unified diff parser and line-numbered viewer with file status summary (`M`/`A`/`D`/`R` + `+add`/`-del`) and `onLineComment(file, line, content)` callback.

Built strictly on `@mistriwork/mistri/ui` primitives and Mistri CSS design tokens, so free-form `pages/*.page.tsx` pages share the host React instance, theme look, and `defineUiKit` slot overrides automatically.

```tsx
import { definePage } from '@mistriwork/mistri/page';
import { AgentComposer, AgentThread, DiffView } from '@mistriwork/agent-ui';
```
