/**
 * The parser's rule for a landing page's or a footer's link, said again at the last moment an href can do harm.
 * A module of its own: the footer is on every App's page, and the landing it is shared with is not.
 */
export function safeHref(href: string): string | undefined {
  return /^(?:https:\/\/|mailto:|tel:)/i.test(href) ? href : undefined;
}
