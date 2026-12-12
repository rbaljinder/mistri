/**
 * Compact lazy-loaded offline sync status indicator and conflict resolution sheet.
 *
 * Mounted in the App header chrome only when `ui.pwa.offline` is enabled (or PWA
 * offline host hooks exist). Quiet when online with an empty queue; displays a
 * compact pill when offline, syncing, holding queued writes, or holding conflicts,
 * and opens a `@mistriwork/ui` `Drawer` sheet to inspect queued writes and retry
 * or discard quarantined conflicts.
 */
import { useState, useSyncExternalStore } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Drawer } from '@mistriwork/ui/Drawer.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import {
  flushOfflineQueue,
  offlineSyncSnapshot,
  resolveOfflineConflict,
  subscribeOfflineSync,
  type OfflineSyncSnapshot,
} from '../pwaOfflineBridge.js';
import { say } from '../copy/shell/components/OfflineSyncIndicator.js';
import './OfflineSyncIndicator.css';

export function OfflineSyncIndicator() {
  const snapshot: OfflineSyncSnapshot = useSyncExternalStore(subscribeOfflineSync, offlineSyncSnapshot, offlineSyncSnapshot);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const pendingCount = snapshot.pending.length;
  const conflictCount = snapshot.conflicts.length;
  const shouldShow = !snapshot.online || snapshot.syncing || pendingCount > 0 || conflictCount > 0 || open;

  if (!shouldShow) return null;

  const triggerText =
    conflictCount > 0
      ? say('conflictsStatus', { count: conflictCount })
      : snapshot.syncing
        ? say('syncing')
        : !snapshot.online && pendingCount > 0
          ? say('offlinePending', { count: pendingCount })
          : !snapshot.online
            ? say('offline')
            : say('pendingStatus', { count: pendingCount });

  const dotState =
    conflictCount > 0 ? 'critical' : !snapshot.online ? 'warning' : snapshot.syncing || pendingCount > 0 ? 'info' : 'neutral';

  const handleSyncNow = async () => {
    await flushOfflineQueue();
  };

  const handleResolve = async (id: string, action: 'retry' | 'discard') => {
    setBusyId(id);
    try {
      await resolveOfflineConflict(id, action);
    } finally {
      setBusyId((current) => (current === id ? null : current));
    }
  };

  return (
    <>
      <Button
        variant={conflictCount > 0 ? 'danger-soft' : 'soft'}
        size="sm"
        shape="pill"
        className="offline-sync-trigger"
        ariaLabel={`${triggerText} — ${say('openSyncQueue')}`}
        onClick={() => setOpen(true)}
      >
        <span className="offline-sync-dot" data-state={dotState} aria-hidden="true" />
        <span>{triggerText}</span>
      </Button>
      <Drawer
        open={open}
        onOpenChange={(next) => setOpen(next)}
        title={say('sheetTitle')}
        closeLabel={say('common.close')}
        className="offline-sync-sheet"
      >
        <div className="offline-sync-sheet-body">
          <div className="offline-sync-summary">
            <div className="offline-sync-badges">
              <Badge tone={snapshot.online ? 'good' : 'warning'} pill>
                {snapshot.online ? say('online') : say('offline')}
              </Badge>
              {conflictCount > 0 && (
                <Badge tone="critical" pill>
                  {say('conflictsStatus', { count: conflictCount })}
                </Badge>
              )}
              {pendingCount > 0 && (
                <Badge tone="info" pill>
                  {say('pendingStatus', { count: pendingCount })}
                </Badge>
              )}
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={snapshot.syncing}
              disabled={!snapshot.online || pendingCount === 0}
              onClick={() => void handleSyncNow()}
            >
              {say('syncNow')}
            </Button>
          </div>

          {conflictCount > 0 && (
            <section className="offline-sync-section">
              <h3 className="offline-sync-section-title">{say('conflictsHeading')}</h3>
              <p className="offline-sync-note">{say('conflictsExplanation')}</p>
              <ul className="offline-sync-list">
                {snapshot.conflicts.map((conflict) => {
                  const busy = busyId === conflict.id || snapshot.syncing;
                  return (
                    <li key={conflict.id} className="offline-sync-item is-conflict">
                      <div className="offline-sync-item-head">
                        <span className="offline-sync-item-label">{conflict.item.label || conflict.item.url}</span>
                        <Badge tone="critical" pill>
                          {say('httpStatus', { status: conflict.status })}
                        </Badge>
                      </div>
                      {conflict.detail && <p className="offline-sync-item-detail">{conflict.detail}</p>}
                      <div className="offline-sync-item-actions">
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void handleResolve(conflict.id, 'retry')}>
                          {say('retry')}
                        </Button>
                        <Button variant="danger-soft" size="sm" disabled={busy} onClick={() => void handleResolve(conflict.id, 'discard')}>
                          {say('discard')}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {pendingCount > 0 && (
            <section className="offline-sync-section">
              <h3 className="offline-sync-section-title">{say('pendingHeading')}</h3>
              <ul className="offline-sync-list">
                {snapshot.pending.map((item) => (
                  <li key={item.id} className="offline-sync-item is-pending">
                    <div className="offline-sync-item-head">
                      <span className="offline-sync-item-label">{item.label || item.url}</span>
                      <Badge tone="neutral" pill>
                        {item.method}
                      </Badge>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {conflictCount === 0 && pendingCount === 0 && (
            <p className="offline-sync-empty">{snapshot.online ? say('allSynced') : say('offlineEmpty')}</p>
          )}
        </div>
      </Drawer>
    </>
  );
}
