/**
 * The signed-in person's notices: the bell's menu of the latest, and the
 * room that lists them all (`/{app}/notifications`). Loaded the first time
 * either is opened (onDemand), so an App's first page carries the bell alone.
 *
 * The server answers for this reader (server/inbox.ts): only their own
 * notices, only those whose record they can still read, and the words only
 * where they may read every column those were filled from. This module says
 * what it was handed. Opening a notice marks it read and opens its record;
 * "Mark all read" is the reader's own notices, all of them.
 */
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, go, rowView, toast } from '@mistriwork/kit/client/core.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { inboxEntry } from '../publicAddress.js';
import { Button } from '@mistriwork/ui/Button.js';
import { useCrumbSlots } from '@mistriwork/kit/client/components/crumbSlot.js';
import { DropItem } from '@mistriwork/ui/DropMenu.js';
import { INBOX_QUERY, unreadWord } from './inboxModel.js';
import { useRoomTitle } from './useRoomTitle.js';
import { Empty, Problem } from '@mistriwork/kit/client/components/Notes.js';
import './Inbox.css';
import './InboxList.css';
import { say } from '../copy/shell/components/InboxList.js';

export interface InboxNotice {
  id: number;
  at: string;
  title: string;
  resource: string;
  key: Record<string, string | number>;
  by?: string;
  action?: string;
  read: boolean;
}
interface InboxPage {
  notices: InboxNotice[];
  unread: number;
  more?: number;
  email?: boolean;
}

/** How many the bell's menu shows: the latest, read or not. */
const MENU_SIZE = 8;
/** A page of the room. */
const PAGE_SIZE = 30;

const when = (at: string): string => {
  const moment = new Date(at);
  return Number.isNaN(moment.getTime()) ? at : formatDateTime(moment);
};

const isToday = (at: string): boolean => {
  const moment = new Date(at);
  if (Number.isNaN(moment.getTime())) return false;
  const now = new Date();
  return moment.getFullYear() === now.getFullYear() && moment.getMonth() === now.getMonth() && moment.getDate() === now.getDate();
};

/** Mark notices read (these ids, or every one), then let every inbox read ask again. */
function useMarkRead() {
  const client = useQueryClient();
  return async (which: { ids: number[] } | { all: true }) => {
    try {
      await api('/api/inbox/read', which);
    } finally {
      await client.invalidateQueries({ queryKey: [INBOX_QUERY] });
    }
  };
}

/** A mark the server did not take, said: the notice stays unread, and a button that did nothing would not say why. */
const refusedMark = (error: unknown) => toast((error as Error).message, 'error');

/** Open a notice's record, read now. A mark that fails still opens the record: the notice stays unread, which is true. */
function useOpenNotice() {
  const mark = useMarkRead();
  return (notice: InboxNotice) => {
    if (!notice.read) void mark({ ids: [notice.id] }).catch(() => {});
    go(rowView(notice.resource, notice.key, Object.values(notice.key).join(' · ')), 'reset');
  };
}

/** One notice's words: what happened, then timestamp and source, quieter. */
function NoticeText({ notice }: { notice: InboxNotice }) {
  return (
    <>
      <span className="inbox-dot" aria-hidden="true" />
      <span className="inbox-text">
        {!notice.read && <span className="visually-hidden">{say('unread')} </span>}
        <span className="inbox-title">{notice.title}</span>
        <span className="inbox-meta">
          <time dateTime={notice.at}>{when(notice.at)}</time>
          {notice.by ? (
            <>
              <span className="inbox-meta-sep" aria-hidden="true">
                ·
              </span>
              <span className="inbox-meta-source">{notice.by}</span>
            </>
          ) : null}
        </span>
      </span>
    </>
  );
}

/** The bell's menu: the latest notices as items, Mark all read, and the way to the room. */
export function InboxMenu({ onClose }: { onClose: () => void }) {
  const latest = useQuery({
    queryKey: [INBOX_QUERY, 'menu'],
    queryFn: async () => (await api('/api/inbox', { limit: MENU_SIZE })) as InboxPage,
    staleTime: 0,
  });
  const open = useOpenNotice();
  const mark = useMarkRead();
  const notices = latest.data?.notices ?? [];
  const unread = latest.data?.unread ?? 0;
  const todayNotices = notices.filter((notice) => isToday(notice.at));
  const earlierNotices = notices.filter((notice) => !isToday(notice.at));
  const renderItem = (notice: InboxNotice) => (
    <DropItem
      key={notice.id}
      className={`inbox-item${notice.read ? '' : ' unread'}`}
      onClick={() => {
        onClose();
        open(notice);
      }}
    >
      <NoticeText notice={notice} />
    </DropItem>
  );
  return (
    <div className="inbox-menu">
      <div className="inbox-menu-head">
        <span className="inbox-menu-title">{say('notifications')}</span>
        {unread > 0 && (
          <DropItem className="inbox-menu-mark" closeOnClick={false} onClick={() => void mark({ all: true }).catch(refusedMark)}>
            {say('markAllRead')}
          </DropItem>
        )}
      </div>
      {latest.isPending ? (
        <p className="inbox-menu-note" role="status">
          {say('common.loading')}
        </p>
      ) : latest.isError ? (
        <p className="inbox-menu-note" role="alert">
          {(latest.error as Error).message}
        </p>
      ) : !notices.length ? (
        <p className="inbox-menu-note">{say('nothingYetWhenSomeone')}</p>
      ) : (
        <div className="inbox-menu-list">
          {todayNotices.length > 0 && (
            <>
              <div className="inbox-menu-group" role="presentation">
                {say('today')}
              </div>
              {todayNotices.map(renderItem)}
            </>
          )}
          {earlierNotices.length > 0 && (
            <>
              <div className="inbox-menu-group" role="presentation">
                {say('earlier')}
              </div>
              {earlierNotices.map(renderItem)}
            </>
          )}
        </div>
      )}
      <DropItem
        className="inbox-menu-all"
        onClick={() => {
          onClose();
          go(inboxEntry() as never, 'reset');
        }}
      >
        {say('seeAllNotifications')}
      </DropItem>
    </div>
  );
}

/** Whether this reader's notices are emailed too: shown only in an App that emails them (the reply says). */
function EmailChoice({ on }: { on: boolean }) {
  const client = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState('');
  const change = async (email: boolean) => {
    setSaving(true);
    setFailed('');
    try {
      await api('/api/inbox/email', { email });
    } catch (error) {
      setFailed((error as Error).message);
    } finally {
      // Read again before the box is given back: until then it says the choice just replaced.
      await client.invalidateQueries({ queryKey: [INBOX_QUERY] });
      setSaving(false);
    }
  };
  return (
    <div className="inbox-email">
      <label>
        <input type="checkbox" checked={on} disabled={saving} onChange={(event) => void change(event.target.checked)} />{' '}
        {say('emailMeTheseToo')}
      </label>
      {failed && (
        <span role="alert" className="inbox-email-note">
          {failed}
        </span>
      )}
    </div>
  );
}

/** The room: every notice, newest first, All or Unread, a page at a time. */
export function InboxRoom() {
  const [unreadOnly, setUnreadOnly] = useState(false);
  const tabsId = useId();
  const allTabRef = useRef<HTMLButtonElement>(null);
  const unreadTabRef = useRef<HTMLButtonElement>(null);
  const pages = useInfiniteQuery({
    queryKey: [INBOX_QUERY, 'room', unreadOnly],
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ pageParam }) =>
      (await api('/api/inbox', {
        limit: PAGE_SIZE,
        ...(unreadOnly ? { unread: true } : {}),
        ...(pageParam === undefined ? {} : { before: pageParam }),
      })) as InboxPage,
    getNextPageParam: (last: InboxPage) => last.more,
    staleTime: 0,
  });
  const open = useOpenNotice();
  const mark = useMarkRead();
  const [marking, setMarking] = useState(false);
  const notices = pages.data?.pages.flatMap((page) => page.notices) ?? [];
  const unread = pages.data?.pages[0]?.unread ?? 0;
  const markAll = async () => {
    setMarking(true);
    try {
      await mark({ all: true });
    } catch (error) {
      refusedMark(error);
    } finally {
      setMarking(false);
    }
  };
  const selectTab = (nextUnread: boolean) => {
    setUnreadOnly(nextUnread);
    (nextUnread ? unreadTabRef : allTabRef).current?.focus();
  };
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      event.preventDefault();
      selectTab(!unreadOnly);
    } else if (event.key === 'Home') {
      event.preventDefault();
      selectTab(false);
    } else if (event.key === 'End') {
      event.preventDefault();
      selectTab(true);
    }
  };
  /* The room names itself in the crumb bar, as a list does (docs/design.md):
     its title and count after the trail, Mark all read at the bar's end. */
  const crumbs = useCrumbSlots();
  useRoomTitle(say('notifications'));
  const title = (
    <>
      <h1 className="applist-title" id="inbox-room-title">
        {say('notifications')}
      </h1>
      {unread > 0 && <span className="applist-count">{say('unreadCount', { count: unreadWord(unread) })}</span>}
    </>
  );
  const markAllButton =
    unread > 0 ? (
      <Button variant="ghost" size="sm" loading={marking} loadingLabel={say('marking')} onClick={() => void markAll()}>
        {say('markAllRead')}
      </Button>
    ) : null;
  const allTabId = `${tabsId}-tab-all`;
  const unreadTabId = `${tabsId}-tab-unread`;
  const panelId = `${tabsId}-panel`;
  return (
    <section className="inbox-room" aria-labelledby="inbox-room-title">
      {crumbs.note ? (
        <>
          {createPortal(title, crumbs.note)}
          {crumbs.tools && markAllButton && createPortal(markAllButton, crumbs.tools)}
        </>
      ) : (
        <div className="inbox-room-head">
          {title}
          {markAllButton}
        </div>
      )}
      <div className="tabs" data-scrolls="" role="tablist" aria-label={say('whichNotifications')}>
        <button
          ref={allTabRef}
          id={allTabId}
          type="button"
          role="tab"
          className="tab"
          aria-selected={!unreadOnly}
          aria-controls={panelId}
          tabIndex={!unreadOnly ? 0 : -1}
          onKeyDown={onTabKeyDown}
          onClick={() => setUnreadOnly(false)}
        >
          <span>{say('common.all')}</span>
        </button>
        <button
          ref={unreadTabRef}
          id={unreadTabId}
          type="button"
          role="tab"
          className="tab"
          aria-selected={unreadOnly}
          aria-controls={panelId}
          tabIndex={unreadOnly ? 0 : -1}
          onKeyDown={onTabKeyDown}
          onClick={() => setUnreadOnly(true)}
        >
          <span>{say('unreadTab')}</span>
        </button>
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={unreadOnly ? unreadTabId : allTabId}>
        {typeof pages.data?.pages[0]?.email === 'boolean' && <EmailChoice on={pages.data.pages[0].email} />}
        {pages.isPending ? (
          <p className="loading" role="status">
            {say('common.loading')}
          </p>
        ) : pages.isError ? (
          <Problem text={(pages.error as Error).message} />
        ) : !notices.length ? (
          <Empty
            text={unreadOnly ? say('nothingUnread') : say('noNotificationsYet')}
            detail={unreadOnly ? undefined : say('whenSomeoneRepliesToYouAssigns')}
            room
          />
        ) : (
          <ol className="inbox-list">
            {notices.map((notice) => (
              <li key={notice.id} className={`inbox-row${notice.read ? '' : ' unread'}`}>
                <button type="button" className="inbox-open" onClick={() => open(notice)}>
                  <NoticeText notice={notice} />
                </button>
                {!notice.read && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="inbox-mark"
                    onClick={() => void mark({ ids: [notice.id] }).catch(refusedMark)}
                  >
                    {say('markRead')}
                    <span className="visually-hidden">: {notice.title}</span>
                  </Button>
                )}
              </li>
            ))}
          </ol>
        )}
        {pages.hasNextPage && (
          <div className="inbox-more">
            <Button
              variant="secondary"
              size="sm"
              loading={pages.isFetchingNextPage}
              loadingLabel={say('common.loading')}
              onClick={() => void pages.fetchNextPage()}
            >
              {say('showOlder')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
