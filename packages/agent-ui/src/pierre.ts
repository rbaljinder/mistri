/**
 * `@mistriwork/agent-ui/pierre`: Optional adapter connecting `@pierre/diffs`
 * (and lazy `@pierre/diffs/edit`) and `@pierre/trees` into `@mistriwork/agent-ui`.
 */
export { PierreCodeSurface, PierreDiffSurface, PierreFileTree, createPierreSurfaces } from './pierreAdapter.js';
export type {
  PierreAdapterOptions,
  PierreCodeSurfaceProps,
  PierreCommonOptions,
  PierreDiffLineAnnotation,
  PierreDiffSurfaceProps,
  PierreDiffsReactModule,
  PierreEditCompleteResult,
  PierreEditEvent,
  PierreEditProviderProps,
  PierreEditorFactory,
  PierreFileContents,
  PierreFileProps,
  PierreFileTreeProps,
  PierreLineAnnotation,
  PierreMultiFileDiffProps,
  PierrePatchDiffProps,
  PierreSelectionRange,
  PierreThemeConfig,
  PierreTreesReactModule,
} from './pierreAdapter.js';
