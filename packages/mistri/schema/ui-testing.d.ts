/**
 * `@mistriwork/mistri/ui/testing`: a custom component drawn in a test as the page draws
 * it, over typed fixture rows instead of a server. Vitest with happy-dom (or
 * jsdom) and Testing Library — install `@testing-library/react` beside it.
 *
 *   import { fixtures, renderSection } from '@mistriwork/mistri/ui/testing';
 *   const data = fixtures<Rows>({ pay_run: [{ id: 1, title: 'Aug 1–15', pay_date: '2026-08-20', status: 'paid' }] });
 *   const view = renderSection(PayHistory, payHistory, { data, width: 390 });
 *   view.getByRole('list');
 *
 * Each declared read is the fixture rows of its resource with the
 * declaration's own `show`, `sort` and `limit` applied — what the planner
 * would have asked for; its query is the server's to judge, so the rows a test
 * gives are the rows it answered. Navigation is recorded, never followed.
 */
import type { RenderResult } from '@testing-library/react';
import type { ComponentType } from 'react';
import type { OpenMode, Tone, UiRow, ValueDisplay } from './ui.js';
import type { FlagValue } from './app.js';

/** Rows by resource, and the display rules the App would dress them with. */
export interface Fixtures { tables: Record<string, readonly UiRow[]>; display: Record<string, ValueDisplay> }

/** Typed fixture rows — `fixtures<Rows>({ pay_run: [{ id: 1, … }] })` — and, by `resource.column`, display rules: `{ display: { 'pay_run.status': { tone: {…} } } }`. */
export declare function fixtures<R = Record<string, UiRow>>(
  tables: { [T in keyof R]?: ReadonlyArray<Partial<R[T]>> },
  options?: { display?: Record<string, ValueDisplay> },
): Fixtures;

export type Navigation =
  | { kind: 'record'; resource: string; key: Readonly<Record<string, unknown>>; mode: OpenMode }
  | { kind: 'view'; view: string; tab?: string }
  | { kind: 'form'; view: string; prefill: Readonly<Record<string, string | number>>; at?: string }
  | { kind: 'address'; href: string }
  | { kind: 'composer'; text: string; mode?: 'reply' | 'note' }
  | { kind: 'assistant'; about?: { table: string; id: string | number }; text?: string };

/** A command a component ran or opened, recorded instead of sent. */
export interface CommandCall { command: string; mode: 'run' | 'open'; key: Readonly<Record<string, unknown>>; input?: Readonly<Record<string, unknown>> }
export type CommandOutcome =
  | { status: 'queued'; queueId:string; requestKey:string; message:string }
  | { status: 'applied'; message?: string; output?: unknown }
  | { status: 'refused'; message: string; code?: 'stale'; fields?: Readonly<Record<string, string>> }
  | { status: 'closed' }
  | { status: 'unknown'; message: string; check(options?: { challenge?: string }): Promise<CommandOutcome> };

/** The App's catalog as a test holds it: its tables, each with its columns (the shape of the schema the App serves). A row is
    then titled as the App titles it (the table's name column, else its key), and a `useOptions(resource)` picker keys by the table's own key. */
export interface FixtureCatalog {
  tables: ReadonlyArray<{
    name: string;
    id?: string;
    columns: ReadonlyArray<{ name: string; type: string; primaryKey?: boolean; nullable?: boolean; references?: unknown; allowed?: readonly string[] }>;
  }>;
}

export interface RenderOptions {
  /** The App's catalog: what a row is titled by (a record button's name, a breadcrumb) and a resource's picker keys by. Without it the host guesses: `title`, `name`, `label`, `subject`, then `id`. */
  catalog?: FixtureCatalog;
  /** Whether the App serves the reader an assistant, for `useAssistant`: offered unless false. An opening is recorded
      in `navigations` as `{ kind: 'assistant', about, text }`. */
  assistant?: boolean;
  /** Evaluated values only; these fixtures never grant access or record exposure. */
  flags?: Readonly<Record<string, FlagValue>>;
  data?: Fixtures;
  /** The page's record, for a section that declares `record`: its declared fields are read from here. A record's tab
   * page (`pages/<view>/[id]/<tab>.page.tsx`) is drawn on it, and `useRecordKey` answers it. */
  record?: UiRow;
  /** Props over the declaration's own. */
  props?: Record<string, unknown>;
  look?: string;
  /** The theme the look started from, where `look` is `'tenant'`; the look itself when unsaid. */
  preset?: string;
  mode?: 'light' | 'dark';
  /** The section's width in pixels; below 420 it is compact, as on a phone. */
  width?: number;
  /** The App's `ui.locale`, `ui.currency` and `ui.timezone`; en-US and USD unless said. */
  locale?: string;
  currency?: string;
  timezone?: string;
  /** What `useToken` answers, by name. */
  tokens?: Record<string, string>;
  /** Who is reading; signed out unless said. */
  viewer?: { signedIn: boolean; account?: string };
  /** The commands the reader is served, and a page's fixed actions (`useAction`), by id: its label, whether it is available on a record (true unless said), what a run answers
      (applied unless said). A command not named here is not granted, and none is to a signed-out reader. */
  commands?: Record<
    string,
    {
      label?: string;
      available?: (key: Readonly<Record<string, unknown>>) => boolean;
      outcome?: CommandOutcome;
      /** The resource the command writes: a `refresh` that changes it makes a review of it (`prepare`) stale, as live sync does. */
      resource?: string;
      /** Its inputs, by name, as the command declares them, for `useField`: a kind and the rules it is judged by. */
      input?: Record<string, FixtureInput>;
      /** What the server's check of a step answers (`<Steps>`): each named input's problem, by path; none unless said. */
      check?: (input: Readonly<Record<string, unknown>>, names: readonly string[]) => Readonly<Record<string, string>> | undefined;
    }
  >;
  /** A free-form page's address parameters as the reader arrived with them. */
  address?: Record<string, string>;
  /** What a free-form page's loader answers: the page is drawn with it as `data`. */
  loaded?: unknown;
  /** What each of a page's other loaders answers (`page.useLoader('dueFigure')`), by name; one left out answers null. */
  loaders?: Readonly<Record<string, unknown>>;
  /** A custom list's page and its total; its rows are its resource's fixture rows in the view's sort. */
  page?: { index: number; size: number };
  total?: number;
  /** Whether the list offers a selection, as one with bulk actions does. */
  selection?: boolean;
  /** What `useFile` answers, by `resource/key` (`member_avatar/4`): a story's pictures. */
  files?: Record<string, string>;
  /** The App's catalog `useMessage` says, in the language under test: `{ 'help.title': 'Help center' }`. A key left out is said as itself. */
  messages?: Record<string, string>;
  /** Where what a page announces (`<CommandButton>`'s outcome, a refusal) is collected, for a test to read; it is also
      drawn in a `status` region, so `findByText` reads it as a person hears it. */
  announced?: { text: string; tone: 'ok' | 'warning' | 'error' }[];
  /** The resources the reader may not read, with the status the server refuses each with (401 signed out, 403 not this role):
      a read of one fails as the page's does, so the refused state is what is drawn. */
  refused?: Record<string, 401 | 403>;
  /** The form views the reader is served, for `page.useForm`, by view id. A form not named here is not granted, and none
      is to a signed-out reader. */
  forms?: Record<string, FixtureForm>;
}

/** One input of a fixture's command, as the command declares it: what `useField` binds to and judges by. */
export interface FixtureInput {
  type: 'text' | 'textarea' | 'number' | 'money' | 'boolean' | 'date' | 'reference';
  label?: string;
  required?: boolean;
  min?: number;
  max?: number;
  maxLength?: number;
  /** A money input kept in minor units, in `currency` (the App's unless said). */
  minor?: boolean;
  currency?: string;
  /** A reference's resource, whose fixture rows are its choices (`useOptions`), by its key (`id`) and label (`name`) columns.
      A resource in `refused` takes the reader's access to them away. */
  from?: string;
  by?: string;
  labelColumn?: string;
}
/** A form view as a page's test serves it: its draft as the server would resume it, and how an opening ends (closed unless said). */
export interface FixtureForm {
  label?: string;
  steps?: ReadonlyArray<{ id: string; label: string }>;
  draft?: { saved: readonly string[]; step: string | null; expiresAt: string | null } | null;
  /** A submit was sent and its result is not known: `startOver()` refuses. */
  pending?: boolean;
  outcome?:
    | { status: 'done'; message?: string }
    | { status: 'received'; reference: string; message?: string }
    | { status: 'queued'; queueId:string; requestKey:string; message:string }
  | { status: 'processing'; message: string }
    | { status: 'saved'; saved: readonly string[] }
    | { status: 'closed' };
}

/** What changed on the server between two reads: a resource's rows now, and the whole refused set now (a resource left out is readable again). */
export interface FixtureChange {
  data?: Record<string, readonly UiRow[]>;
  refused?: Record<string, 401 | 403>;
  /** What each of the page's loaders answers now, by name (`page.useLoader`); the page's own `loader` answers `loaded`. */
  loaders?: Readonly<Record<string, unknown>>;
}

type Drawn = RenderResult & {
  navigations: Navigation[];
  commands: CommandCall[];
  /** The server changed under the drawn page and every read was asked again, as a live update asks; resolves once they answered.
      A read that fails now keeps its last good rows (`isStale`, `refreshError`); one never answered shows its refused state.
      A resource it changes makes every review of it (`prepare`) stale. */
  refresh(change?: FixtureChange): Promise<void>;
  /** Queries over one region of the page, so a test never runs `getByRole` over the whole of it: a section, group or list whose
      `aria-label` is `name`, or the section a `<Panel title={name}>` draws. Throws when none, or more than one, has the name. */
  region(name: string): import('@testing-library/react').BoundFunctions<typeof import('@testing-library/react').queries>;
};

/** Draw a custom section's component: its declared reads answered from `data`, its record from `record`, its props with their defaults. */
export declare function renderSection<P>(component: ComponentType<P>, declaration: object, options?: RenderOptions): Drawn;
/** Draw a list view's custom presentation (`customList`): a page of its resource's fixture rows with the presentation's `show`. */
export declare function renderList<P>(component: ComponentType<P>, view: object, options?: RenderOptions): Drawn;
/** Draw a free-form page (`definePage`'s result) within its declared reads and commands, `loaded` as its loader's `data`, its
    address parameters from `address`, kept as the page moves. */
export declare function renderPage(page: ComponentType<never> & { definition: object }, options?: RenderOptions): Drawn;

/** Draw a value renderer on one value, as a record field (`context: 'record'`) or a cell (`'grid'`, compact). */
export declare function renderValue<P>(component: ComponentType<P>, declaration: { id: string }, value: {
  value: unknown; row?: UiRow; column: { name: string; resource: string }; context?: 'grid' | 'record' | 'card';
}, options?: RenderOptions): Drawn;
/** Draw an input component standing in a form's field: `changes` is every value it handed back, `value()` what the form holds now. */
export declare function renderInput<P>(component: ComponentType<P>, declaration: { id: string }, field: {
  value: string | number | boolean | null; name: string; resource?: string; label?: string; required?: boolean; context?: 'edit' | 'new' | 'command';
}, options?: RenderOptions): Drawn & { changes: Array<string | number | boolean | null>; value(): string | number | boolean | null };

/** One example of a component: `export const Phone = example({ width: 360, mode: 'dark' })` in its `*.examples.tsx`. */
export interface Example { args: RenderOptions; name?: string }
export declare function example(options: RenderOptions, name?: string): Example;
/**
 * A component's examples — the default export of an App's `widgets/*.examples.tsx`, beside one `export const Name = example({…})`
 * each. Storybook draws each as a story (its indexer reads the `example(` exports), and a test draws the same one with `renderExample`.
 */
export declare function examples(component: ComponentType<never>, declaration: object, shared?: RenderOptions, meta?: { title?: string }): {
  title?: string; component: ComponentType<never>; parameters: { mistri: { declaration: object; shared: RenderOptions } }; render(args: RenderOptions): unknown;
};
/** Draw one of a component's examples as its story draws it. */
export declare function renderExample(meta: ReturnType<typeof examples>, story: Example, options?: RenderOptions): Drawn;

export type { Tone };

/** A `<Board>`, or a list view's board presentation, as a person meets it: cards in lanes. Each answers the element and throws when it is missing or ambiguous. `scope` narrows the search (`view.region('Work').getByRole…` is the other way in). */
export declare const board: {
  /** The lane titled `name`. */
  lane(name: string, scope?: HTMLElement): HTMLElement;
  /** The card titled `title`. */
  card(title: string, scope?: HTMLElement): HTMLElement;
  /** Drops the card titled `title` into the lane `toLane`, as a pointer does; the board runs the move the page declared. */
  move(title: string, toLane: string, scope?: HTMLElement): void;
};
/** A `<Calendar>`, or a list view's calendar presentation: events on days. */
export declare const calendar: {
  /** The event titled `title`. */
  event(title: string, scope?: HTMLElement): HTMLElement;
  /** The day `date` (`YYYY-MM-DD`): the grid's cell, or the agenda's entry on a phone. */
  day(date: string, scope?: HTMLElement): HTMLElement;
};
