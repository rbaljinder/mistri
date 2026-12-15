/** A failed server read cannot stand in for a successful empty result in HTML or hydration state. */
export class PageReadUnavailable extends Error {
  readonly code = 'MISTRI_PAGE_READ_UNAVAILABLE';

  constructor() {
    super('Page data is temporarily unavailable.');
  }

  /** The Vite renderer and the HTTP server load separate copies of this module. */
  static is(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'MISTRI_PAGE_READ_UNAVAILABLE';
  }

  static fallback<T>(error: unknown, value: T): T {
    if (PageReadUnavailable.is(error)) throw error;
    return value;
  }
}
