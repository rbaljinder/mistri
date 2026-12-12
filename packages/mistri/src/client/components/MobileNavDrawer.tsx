/** The App menu on a phone: the sidebar's own tree in a modal drawer. */
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Modal } from '@mistriwork/ui/Modal.js';
import { Sidebar } from '@mistriwork/kit/client/components/Sidebar.js';
import { Icon } from '@mistriwork/kit/client/components/Icon.js';
import type { AppPayloadApp } from '../../shared/appPayload.js';
import { message, messageLanguage, subscribeMessages } from '@mistriwork/kit/client/messages.js';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.js';
import { openPalette } from '@mistriwork/kit/client/palette.js';
import { headerSearchShown } from '../publicVisitor.js';
import { personFacing } from '@mistriwork/kit/client/audience.js';
import { say } from '@mistriwork/kit/client/copy/shell/components/MobileNavDrawer.js';
import type { ShownApp } from '@mistriwork/kit/client/components/appRooms.js';
import { shellQuery } from '@mistriwork/kit/client/shellHost.js';
import './MobileNavDrawer.css';

interface MobileNavDrawerProps {
  app: Partial<Pick<AppPayloadApp, 'name' | 'ui' | 'nav' | 'views' | 'resources' | 'home'>>;
}

export function MobileNavDrawer({ app }: MobileNavDrawerProps) {
  useSyncExternalStore(subscribeMessages, messageLanguage, messageLanguage);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="tn-mobile-menu"
        aria-expanded={open}
        aria-controls="mobile-app-navigation"
        onClick={() => setOpen(true)}
      >
        <Icon name="list" />
        <span>{message('navigation.menu')}</span>
      </button>
      {open ? <MobileDrawerContents app={app} onClose={() => setOpen(false)} finalFocus={trigger} /> : null}
    </>
  );
}

function MobileDrawerContents({
  app,
  onClose,
  finalFocus,
}: MobileNavDrawerProps & { onClose: () => void; finalFocus: RefObject<HTMLElement | null> }) {
  const [list, setList] = useState<HTMLUListElement | null>(null);
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  const name = app.name ?? 'App';
  return (
    <Modal
      className="mobile-nav-drawer"
      onClose={onClose}
      initialFocus={close}
      finalFocus={finalFocus}
      fullscreen={false}
      ariaLabel={say('navigation', { name })}
    >
      <nav id="mobile-app-navigation" className="mobile-nav-sidebar sidebar" aria-label={say('menu', { name })}>
        <header className="mobile-nav-head">
          <strong>{name}</strong>
          <span className="mobile-nav-head-actions">
            {headerSearchShown(app.ui?.shell?.search) && !personFacing() ? (
              <button
                type="button"
                className="mobile-nav-search"
                onClick={() => {
                  onClose();
                  queueMicrotask(openPalette);
                }}
              >
                {message('navigation.search')}
              </button>
            ) : null}
            <button ref={close} type="button" className="mobile-nav-close" aria-label={message('navigation.closeMenu')} onClick={onClose}>
              <Icon name="x" size={16} />
            </button>
          </span>
        </header>
        {/* At the top of the menu, then that workspace's entries: a phone's header has no room for a row of them. */}
        {app.nav ? <WorkspaceSwitcher app={app as ShownApp} variant="drawer" /> : null}
        <ul ref={setList} className="mobile-nav-list" />
        <AccountRows onClose={onClose} />
        <div ref={setFooter} className="mobile-nav-footer" />
        {list ? createPortal(<Sidebar tabNavigation host={list} footerHost={footer} onSelect={onClose} />, list) : null}
      </nav>
    </Modal>
  );
}

/**
 * The reader's own entries at the menu's foot: their settings, and their account with the way out. On a phone the
 * bar's gear and initials are small marks with no words, and a person looking for "sign out" looks in the menu.
 * Each row presses the bar's own control, so the settings room and the account's menu (its sign-out and what guards
 * it) stay in one place (AccountControl.tsx).
 */
function AccountRows({ onClose }: { onClose: () => void }) {
  const [controls, setControls] = useState<{
    settings: HTMLButtonElement | null;
    account: HTMLButtonElement | null;
  }>({ settings: null, account: null });

  useEffect(() => {
    setControls({
      settings: shellQuery<HTMLButtonElement>('.settings-trigger'),
      account: shellQuery<HTMLButtonElement>('.account-menu button.account, button.account'),
    });
  }, []);

  if (!controls.settings && !controls.account) return null;
  const press = (control: HTMLButtonElement) => () => {
    onClose();
    // After the drawer has given the focus back, so the menu it opens is not closed by that.
    queueMicrotask(() => control.click());
  };
  return (
    <ul className="mobile-nav-list mobile-nav-account">
      {controls.settings && (
        <li>
          <button type="button" onClick={press(controls.settings)}>
            <Icon name="gear" className="nav-icon" />
            <span className="nav-label">{message('common.settings')}</span>
          </button>
        </li>
      )}
      {controls.account && (
        <li>
          <button type="button" onClick={press(controls.account)}>
            <Icon name="user" className="nav-icon" />
            <span className="nav-label">{say('account')}</span>
          </button>
        </li>
      )}
    </ul>
  );
}
