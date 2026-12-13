/** Fit the workbench rails around a minimum center width without changing saved preferences. */
type Rail = 'sidebar' | 'inspector';

interface RailSize {
  preferred: number;
  min: number;
  max: number;
  visible: boolean;
}

/** The vertical separators in workbench.css each occupy one CSS pixel. */
export function fitWorkbench(width: number, minimum: number, sidebar: RailSize, inspector: RailSize, order: readonly Rail[]) {
  const rails = { sidebar, inspector };
  const priority = [...new Set<Rail>([...order, 'inspector', 'sidebar'])];
  const visible = { sidebar: sidebar.visible, inspector: inspector.visible };
  const room = () => width - minimum - Number(visible.sidebar) - Number(visible.inspector);
  for (const rail of priority) {
    if (room() >= (visible.sidebar ? sidebar.min : 0) + (visible.inspector ? inspector.min : 0)) break;
    visible[rail] = false;
  }
  function preferred(rail: Rail) {
    const { min, max, preferred } = rails[rail];
    return visible[rail] ? Math.max(min, Math.min(max, preferred)) : 0;
  }
  const sizes = { sidebar: preferred('sidebar'), inspector: preferred('inspector') };
  for (const rail of priority) {
    const deficit = sizes.sidebar + sizes.inspector - room();
    if (deficit <= 0) break;
    if (visible[rail]) sizes[rail] = Math.max(rails[rail].min, sizes[rail] - deficit);
  }
  return {
    showSidebar: visible.sidebar,
    showInspector: visible.inspector,
    sidebarWidth: sizes.sidebar,
    inspectorWidth: sizes.inspector,
    maxSidebarWidth: Math.min(sidebar.max, room() - sizes.inspector),
    maxInspectorWidth: Math.min(inspector.max, room() - sizes.sidebar),
  };
}
