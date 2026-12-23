/**
 * Following the App's saves over a stream the server turned away: a browser opens a dropped stream again by itself, and
 * never one answered with an error, so a dev server restarting behind a proxy left the page following nothing.
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('@mistriwork/kit/client/components/mount.js', () => ({ mount: vi.fn(), unmount: vi.fn() }));
vi.mock('@mistriwork/kit/client/requestIdentity.js', () => ({ scopeApiRequest: (url: string) => ({ url }) }));
vi.mock('@mistriwork/kit/client/addressMount.js', () => ({ served: (url: string) => url }));
vi.mock('@mistriwork/kit/client/shellHost.js', () => ({ shellBody: () => document.body }));

class Stream extends EventTarget {
  static opened: Stream[] = [];
  static readonly CLOSED = 2;
  readyState = 0;
  constructor() {
    super();
    Stream.opened.push(this);
  }
  close() {
    this.readyState = 2;
  }
  say(type: string) {
    this.dispatchEvent(new Event(type));
  }
  /** The server answered with an error: the browser gives the stream up. */
  refuse() {
    this.readyState = 2;
    this.say('error');
  }
}
let page: typeof import('./appLive.js');
const reload = vi.fn(async () => {});
const follow = { connection: () => 'lintel', reload, problem: () => undefined };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  Stream.opened = [];
  reload.mockClear();
  vi.stubGlobal('EventSource', Stream);
  page = await import('./appLive.js');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('a stream refused is opened again, and what was saved meanwhile is asked for', async () => {
  page.followAppSaves(follow);
  Stream.opened[0]!.say('hello');
  Stream.opened[0]!.refuse();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Stream.opened.length).toBeGreaterThan(1);
  Stream.opened.at(-1)!.say('hello');
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledTimes(1);
});

test('a stream only dropped is left to the browser, and one the page moved on from is not opened again', async () => {
  page.followAppSaves(follow);
  Stream.opened[0]!.say('error');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Stream.opened).toHaveLength(1);
  Stream.opened[0]!.refuse();
  page.followAppSaves({ ...follow, connection: () => 'tick' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(Stream.opened).toHaveLength(2);
});
