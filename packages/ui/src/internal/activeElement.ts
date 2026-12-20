/**
 * Shadow-DOM-aware activeElement lookup.
 *
 * Inside an open `ShadowRoot`, `document.activeElement` points to the shadow host
 * element rather than the focused descendant inside the shadow tree. Walking into
 * `node.getRootNode()` (or piercing open `shadowRoot` chains when no anchor node is
 * available yet) returns the actual focused element in both light DOM and Shadow DOM.
 */
export function activeElementIn(node?: Node | null): Element | null {
  const root = node?.getRootNode?.();
  if (root && 'activeElement' in root) {
    let active = (root as Document | ShadowRoot).activeElement;
    while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }
  let active: Element | null = typeof document !== 'undefined' ? document.activeElement : null;
  while (active && 'shadowRoot' in active && active.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}
