/**
 * The shell's stylesheets in a host's document, without a `<link>` or a
 * `<style>` of ours anywhere in it.
 *
 * The embed build turns every stylesheet the shell imports into a string,
 * already scoped to `.mistri-root` and nested in one `@layer mistri`
 * (scripts/embed-css.mjs), and a module that hands the string here
 * (config/vite.embed.config.ts, `adoptedCss`). Each becomes a constructed sheet,
 * adopted by the document while a mistri element is on the page and taken
 * back when the last one leaves. A constructed sheet is CSSOM, so a host CSP
 * without `'unsafe-inline'` still applies it, and a host that never renders
 * mistri never sees a rule of ours.
 *
 * Order is arrival order, which is the shell's import order: the first sheet
 * declares the layers inside `mistri`, and a part's sheet loaded on demand
 * (a chart, a look) comes after, as its `<link>` would when served.
 */
const texts: string[] = [];
const made: CSSStyleSheet[] = [];
const targets = new Map<Document | ShadowRoot, number>();
const fallbackTags = new WeakMap<ShadowRoot, HTMLStyleElement[]>();

function ours(): CSSStyleSheet[] {
  while (made.length < texts.length) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(texts[made.length]);
    made.push(sheet);
  }
  return made;
}

function supportsAdopted(target: Document | ShadowRoot): boolean {
  return typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in target && Array.isArray(target.adoptedStyleSheets);
}

function applyTo(target: Document | ShadowRoot): void {
  const active = (targets.get(target) ?? 0) > 0;
  if (supportsAdopted(target)) {
    const mine = new Set(made);
    const theirs = target.adoptedStyleSheets.filter((sheet) => !mine.has(sheet));
    target.adoptedStyleSheets = active ? [...theirs, ...ours()] : theirs;
    return;
  }
  if (typeof ShadowRoot !== 'undefined' && target instanceof ShadowRoot) {
    const tags = fallbackTags.get(target) ?? [];
    if (!active) {
      for (const tag of tags) tag.remove();
      fallbackTags.delete(target);
      return;
    }
    while (tags.length < texts.length) {
      const tag = document.createElement('style');
      tag.setAttribute('data-mistri-shadow-style', '');
      tag.textContent = texts[tags.length] ?? '';
      target.prepend(tag);
      tags.push(tag);
    }
    fallbackTags.set(target, tags);
  }
}

/** A stylesheet the shell imported (called by the build's CSS modules, once each, in import order). */
export function adoptCss(css: string): void {
  texts.push(css);
  for (const target of targets.keys()) applyTo(target);
}

/** A mistri element is on the page (or inside an open ShadowRoot): the sheets are adopted. Returns the release. */
export function holdStyles(target: Document | ShadowRoot = document): () => void {
  targets.set(target, (targets.get(target) ?? 0) + 1);
  applyTo(target);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (targets.get(target) ?? 1) - 1;
    if (next <= 0) targets.delete(target);
    else targets.set(target, next);
    applyTo(target);
  };
}
