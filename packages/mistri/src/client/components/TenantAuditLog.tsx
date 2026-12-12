/**
 * Self-serve tenant security & audit log Settings room: lets tenant administrators
 * filter unified security and activity events (`read`, `command`, `support`, `account`,
 * `admin`) by actor, resource, kind, and date range, page through older events with
 * cursor pagination, and download RFC 4180 CSV, NDJSON, or native Excel (.xlsx) exports
 * over `/api/tenant/audit-log` and `/api/tenant/audit-log/export`.
 *
 * Reuses `IntegrationsForm.css` and `@mistriwork/ui` primitives so zero new CSS bytes
 * are added to the client bundle, and triggers downloads through `shellHost.ts`.
 */
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { formatDateTime, formatNumber } from '@mistriwork/kit/client/locale.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { portalRoot } from '@mistriwork/kit/client/shellHost.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import type { Tone } from '@mistriwork/ui';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedback.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import { say } from '../copy/dashboards/components/TenantAuditLog.js';

type AuditKind = 'read' | 'command' | 'support' | 'account' | 'admin';
type ExportFormat = 'csv' | 'ndjson' | 'xlsx';

interface AuditLogEntry {
  readonly id: string;
  readonly at: string;
  readonly kind: AuditKind;
  readonly actor: string;
  readonly roles?: readonly string[];
  readonly resource?: string;
  readonly action: string;
  readonly record?: string;
  readonly summary: string;
  readonly count?: number;
}

interface AuditLogResponse {
  readonly tenantId?: string;
  readonly entries: AuditLogEntry[];
  readonly nextCursor?: string;
}

interface AuditFilters {
  readonly actor: string;
  readonly resource: string;
  readonly kind: '' | AuditKind;
  readonly since: string;
  readonly until: string;
}

const EMPTY_FILTERS: AuditFilters = Object.freeze({
  actor: '',
  resource: '',
  kind: '',
  since: '',
  until: '',
});

const KIND_TONES: Readonly<Record<AuditKind, Tone>> = Object.freeze({
  read: 'info',
  command: 'accent',
  support: 'warning',
  account: 'neutral',
  admin: 'good',
});

function kindLabel(kind: AuditKind): string {
  switch (kind) {
    case 'read':
      return say('kindRead');
    case 'command':
      return say('kindCommand');
    case 'support':
      return say('kindSupport');
    case 'account':
      return say('kindAccount');
    case 'admin':
      return say('kindAdmin');
  }
}

function dayIsoBoundary(dateText: string, endOfDay: boolean): string | undefined {
  const parts = dateText.split('-').map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (!year || !month || !day) return undefined;
  const date = endOfDay ? new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999)) : new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function buildSearchParams(filters: AuditFilters, extra?: Readonly<Record<string, string | undefined>>): URLSearchParams {
  const params = new URLSearchParams();
  const actor = filters.actor.trim();
  const resource = filters.resource.trim();
  const since = filters.since ? dayIsoBoundary(filters.since, false) : undefined;
  const until = filters.until ? dayIsoBoundary(filters.until, true) : undefined;
  if (actor) params.set('actor', actor);
  if (resource) params.set('resource', resource);
  if (filters.kind) params.set('kind', filters.kind);
  if (since) params.set('since', since);
  if (until) params.set('until', until);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value) params.set(key, value);
    }
  }
  return params;
}

function buildPath(base: string, params: URLSearchParams): string {
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function auditHeaders(): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
  };
}

function formatWhen(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = /filename="([^"]+)"/i.exec(header);
  return match?.[1] || fallback;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const root = portalRoot();
  const url = URL.createObjectURL(blob);
  const anchor = root.ownerDocument.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  root.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function TenantAuditLog({ basePath = '/api/tenant/audit-log' }: { basePath?: string } = {}) {
  const root = basePath.replace(/\/+$/, '');
  const [draft, setDraft] = useState<AuditFilters>(EMPTY_FILTERS);
  const [applied, setApplied] = useState<AuditFilters>(EMPTY_FILTERS);
  const [entries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<'load' | 'more' | ExportFormat | null>('load');

  const fetchPage = useCallback(
    async (filters: AuditFilters, cursor?: string) => {
      const url = buildPath(root, buildSearchParams(filters, cursor ? { cursor } : undefined));
      const res = await fetchServer(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: auditHeaders(),
      });
      let parsed: Record<string, unknown> = {};
      try {
        parsed = (await res.json()) as Record<string, unknown>;
      } catch {
        /* Status code carries the error when body is empty. */
      }
      if (!res.ok) {
        const message = typeof parsed.error === 'string' ? parsed.error : say('couldNotLoad');
        throw Object.assign(new Error(message), { status: res.status });
      }
      return parsed as unknown as AuditLogResponse;
    },
    [root],
  );

  const load = useCallback(
    async (filters: AuditFilters) => {
      setBusy('load');
      setError('');
      setNotice('');
      try {
        const page = await fetchPage(filters);
        setEntries(Array.isArray(page.entries) ? page.entries : []);
        setNextCursor(page.nextCursor);
        setForbidden(false);
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (status === 403) {
          setForbidden(true);
          setEntries([]);
          setNextCursor(undefined);
        } else {
          setError(err instanceof Error ? err.message : say('couldNotLoad'));
          setEntries([]);
          setNextCursor(undefined);
        }
      } finally {
        setBusy(null);
      }
    },
    [fetchPage],
  );

  useEffect(() => {
    void load(applied);
  }, [load, applied]);

  const handleApply = (event: FormEvent) => {
    event.preventDefault();
    setApplied({ ...draft });
  };

  const handleReset = () => {
    setDraft(EMPTY_FILTERS);
    setApplied(EMPTY_FILTERS);
  };

  const handleLoadMore = async () => {
    if (!nextCursor || busy !== null) return;
    setBusy('more');
    setError('');
    try {
      const page = await fetchPage(applied, nextCursor);
      const more = Array.isArray(page.entries) ? page.entries : [];
      setEntries((prev) => [...(prev ?? []), ...more]);
      setNextCursor(page.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : say('couldNotLoad'));
    } finally {
      setBusy(null);
    }
  };

  const handleExport = async (format: ExportFormat) => {
    if (busy !== null) return;
    setBusy(format);
    setError('');
    setNotice('');
    try {
      const url = buildPath(`${root}/export`, buildSearchParams(applied, { format }));
      const res = await fetchServer(url, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: auditHeaders(),
      });
      if (!res.ok) {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = (await res.json()) as Record<string, unknown>;
        } catch {
          /* Fall back to localized message when body is non-JSON. */
        }
        const message = typeof parsed.error === 'string' ? parsed.error : say('exportFailed');
        throw new Error(message);
      }
      const blob = await res.blob();
      const filename = filenameFromDisposition(res.headers.get('content-disposition'), `audit-log.${format}`);
      triggerBlobDownload(blob, filename);
      setNotice(say('exported'));
    } catch (err) {
      setError(err instanceof Error ? err.message : say('exportFailed'));
    } finally {
      setBusy(null);
    }
  };

  if (entries === null && busy === 'load') {
    return (
      <p className="integrations-form-status" role="status">
        {say('loading')}
      </p>
    );
  }

  if (forbidden) {
    return <EmptyState title={say('adminOnlyTitle')} description={say('adminOnly')} />;
  }

  const rows = entries ?? [];

  return (
    <div className="integrations-form">
      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <div className="integrations-form-head-meta">
            <h3>{say('heading')}</h3>
            <p className="integrations-form-note">{say('description')}</p>
          </div>
          <div className="integrations-form-actions">
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void handleExport('csv')}>
              {busy === 'csv' ? say('exporting') : say('exportCsv')}
            </Button>
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void handleExport('ndjson')}>
              {busy === 'ndjson' ? say('exporting') : say('exportNdjson')}
            </Button>
            <Button type="button" size="sm" disabled={busy !== null} onClick={() => void handleExport('xlsx')}>
              {busy === 'xlsx' ? say('exporting') : say('exportXlsx')}
            </Button>
          </div>
        </div>

        <form className="integrations-form-filter-grid" onSubmit={handleApply}>
          <Field label={say('actorLabel')}>
            <input
              data-slot="input"
              type="text"
              placeholder={say('actorPlaceholder')}
              value={draft.actor}
              onChange={(event) => setDraft((prev) => ({ ...prev, actor: event.target.value }))}
            />
          </Field>
          <Field label={say('resourceLabel')}>
            <input
              data-slot="input"
              type="text"
              placeholder={say('resourcePlaceholder')}
              value={draft.resource}
              onChange={(event) => setDraft((prev) => ({ ...prev, resource: event.target.value }))}
            />
          </Field>
          <Field label={say('kindLabel')}>
            <select
              data-slot="input"
              value={draft.kind}
              onChange={(event) => setDraft((prev) => ({ ...prev, kind: event.target.value as '' | AuditKind }))}
            >
              <option value="">{say('kindAll')}</option>
              <option value="read">{say('kindRead')}</option>
              <option value="command">{say('kindCommand')}</option>
              <option value="support">{say('kindSupport')}</option>
              <option value="account">{say('kindAccount')}</option>
              <option value="admin">{say('kindAdmin')}</option>
            </select>
          </Field>
          <Field label={say('sinceLabel')}>
            <input
              data-slot="input"
              type="date"
              value={draft.since}
              onChange={(event) => setDraft((prev) => ({ ...prev, since: event.target.value }))}
            />
          </Field>
          <Field label={say('untilLabel')}>
            <input
              data-slot="input"
              type="date"
              value={draft.until}
              onChange={(event) => setDraft((prev) => ({ ...prev, until: event.target.value }))}
            />
          </Field>
          <div className="integrations-form-filter-actions">
            <Button type="button" disabled={busy !== null} onClick={handleReset}>
              {say('reset')}
            </Button>
            <Button type="submit" variant="primary" disabled={busy !== null}>
              {say('apply')}
            </Button>
          </div>
        </form>

        {error ? (
          <p className="integrations-form-status" data-ok="false" role="alert">
            {error}
          </p>
        ) : null}

        {notice ? (
          <p className="integrations-form-status" data-ok="true" role="status">
            {notice}
          </p>
        ) : null}

        {rows.length === 0 ? (
          <EmptyState title={say('emptyTitle')} description={say('emptyDescription')} />
        ) : (
          <div className="integrations-form-table-wrap">
            <table className="integrations-form-table" aria-label={say('tableLabel')}>
              <thead>
                <tr>
                  <th scope="col">{say('colTime')}</th>
                  <th scope="col">{say('colKind')}</th>
                  <th scope="col">{say('colActor')}</th>
                  <th scope="col">{say('colResource')}</th>
                  <th scope="col">{say('colAction')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((entry) => (
                  <tr key={entry.id}>
                    <td className="integrations-form-cell-mono integrations-form-cell-nowrap">
                      <time dateTime={entry.at}>{formatWhen(entry.at)}</time>
                    </td>
                    <td className="integrations-form-cell-nowrap">
                      <Badge tone={KIND_TONES[entry.kind]} pill>
                        {kindLabel(entry.kind)}
                      </Badge>
                    </td>
                    <td>
                      <div className="integrations-form-cell-wrap">{entry.actor}</div>
                      {entry.roles && entry.roles.length > 0 ? (
                        <div className="integrations-form-note">{entry.roles.join(', ')}</div>
                      ) : null}
                    </td>
                    <td>
                      {entry.resource ? <strong>{entry.resource}</strong> : <span>{say('noneValue')}</span>}
                      {entry.record ? (
                        <div className="integrations-form-chips">
                          <code className="integrations-form-chip">{entry.record}</code>
                        </div>
                      ) : null}
                    </td>
                    <td className="integrations-form-cell-wrap">
                      <strong className="integrations-form-cell-mono">{entry.action}</strong>
                      <div className="integrations-form-note integrations-form-cell-wrap">{entry.summary}</div>
                      {entry.count !== undefined ? (
                        <div className="integrations-form-note">{say('rowCount', { count: formatNumber(entry.count) })}</div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor ? (
          <div className="form-actions">
            <Button type="button" loading={busy === 'more'} loadingLabel={say('loadingMore')} onClick={() => void handleLoadMore()}>
              {say('loadMore')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
