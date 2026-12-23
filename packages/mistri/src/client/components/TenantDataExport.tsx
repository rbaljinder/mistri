/**
 * Self-serve verifiable tenant data portability & GDPR export Settings room:
 * displays exportable tenant-owned tables with live row counts, lets tenant
 * administrators select all or a subset of tables, triggers a downloadable
 * canonical archive via `POST /api/tenant/export`, and displays the resulting
 * `manifestSha256`, table/row counts, signing badge, and one-line offline
 * `mistri tenant verify-archive` CLI command.
 *
 * Reuses `IntegrationsForm.css` and `@mistriwork/ui` primitives so zero new CSS
 * bytes are added to the client bundle, and triggers downloads via `shellHost.ts`.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatNumber } from '@mistriwork/kit/client/locale.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { portalRoot } from '@mistriwork/kit/client/shellHost.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { EmptyState } from '@mistriwork/ui/primitives/feedback.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import { say } from '../copy/dashboards/components/TenantDataExport.js';

interface ExportableTable {
  readonly name: string;
  readonly tenantColumn: string;
  readonly rowCount: number;
}

interface ExportInventory {
  readonly app: string;
  readonly tenantId: string;
  readonly tables: readonly ExportableTable[];
  readonly totalRows: number;
  readonly signed: boolean;
  readonly keyId?: string;
}

interface ExportReceipt {
  readonly filename: string;
  readonly manifestSha256: string;
  readonly tableCount: number;
  readonly totalRows: number;
  readonly signed: boolean;
}

function exportHeaders(writing: boolean): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
    ...(writing ? { 'content-type': 'application/json' } : {}),
  };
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

/** Lazy Settings UI component for self-serve verifiable tenant GDPR/SOC2 archive exports. */
export function TenantDataExport({ basePath = '/api/tenant/export' }: { basePath?: string } = {}) {
  const root = basePath.replace(/\/+$/, '') || '/api/tenant/export';

  const [inventory, setInventory] = useState<ExportInventory | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [receipt, setReceipt] = useState<ExportReceipt | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  /* Shown again after being hidden, the page keeps what the person has ticked: it is read once, not on every showing. */
  const loaded = useRef<string | null>(null);
  const load = useCallback(
    async (isRetry = false) => {
      if (isRetry) setRetrying(true);
      try {
        const res = await fetchServer(root, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: exportHeaders(false),
        });
        let parsed: Record<string, unknown> = {};
        try {
          parsed = (await res.json()) as Record<string, unknown>;
        } catch {
          /* Status code carries the refusal when body is empty. */
        }
        if (!res.ok) {
          if (res.status === 403) {
            setForbidden(true);
            setLoadError('');
            return;
          }
          const message = typeof parsed.error === 'string' ? parsed.error : say('couldNotLoad');
          throw new Error(message);
        }
        const next = parsed as unknown as ExportInventory;
        const tables = Array.isArray(next.tables) ? next.tables : [];
        setInventory({ ...next, tables });
        if (loaded.current !== root) setSelected(new Set(tables.map((table) => table.name)));
        loaded.current = root;
        setForbidden(false);
        setLoadError('');
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : say('couldNotLoad'));
      } finally {
        if (isRetry) setRetrying(false);
      }
    },
    [root],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const toggleTable = (name: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const selectAllTables = () => {
    if (!inventory) return;
    setSelected(new Set(inventory.tables.map((table) => table.name)));
  };

  const clearSelection = () => {
    setSelected(new Set());
  };

  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setError('');
    } catch {
      setCopiedKey(null);
      setError(say('common.theBrowserRefusedClipboard'));
    }
  };

  const handleDownload = async () => {
    if (!inventory || busy || selected.size === 0) return;
    setBusy(true);
    setError('');
    setCopiedKey(null);
    try {
      const chosenTables = inventory.tables.map((table) => table.name).filter((name) => selected.has(name));
      const payload = chosenTables.length === inventory.tables.length ? {} : { tables: chosenTables };
      const res = await fetchServer(root, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: exportHeaders(true),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = (await res.json()) as Record<string, unknown>;
        } catch {
          /* Fall back to localized refusal copy when body is non-JSON. */
        }
        const message = typeof parsed.error === 'string' ? parsed.error : say('downloadFailed');
        throw new Error(message);
      }

      const text = await res.text();
      let manifestSha256 = res.headers.get('x-mistri-archive-sha256') ?? '';
      let tableCount = chosenTables.length;
      let totalRows = inventory.tables.filter((table) => selected.has(table.name)).reduce((sum, table) => sum + table.rowCount, 0);
      let signed = res.headers.get('x-mistri-archive-signed') === 'true';

      try {
        const parsedArchive = JSON.parse(text) as {
          manifest?: { rootSha256?: string; tableCount?: number; totalRows?: number; signature?: unknown };
        };
        if (parsedArchive.manifest) {
          if (!manifestSha256 && typeof parsedArchive.manifest.rootSha256 === 'string') {
            manifestSha256 = parsedArchive.manifest.rootSha256;
          }
          if (typeof parsedArchive.manifest.tableCount === 'number') {
            tableCount = parsedArchive.manifest.tableCount;
          }
          if (typeof parsedArchive.manifest.totalRows === 'number') {
            totalRows = parsedArchive.manifest.totalRows;
          }
          if (parsedArchive.manifest.signature) {
            signed = true;
          }
        }
      } catch {
        /* Header values carry receipt metadata if response text is non-JSON. */
      }

      const fallbackFilename = `tenant-${inventory.tenantId}-archive.json`;
      const filename = filenameFromDisposition(res.headers.get('content-disposition'), fallbackFilename);
      const blob = new Blob([text], { type: 'application/json; charset=utf-8' });
      triggerBlobDownload(blob, filename);

      setReceipt({
        filename,
        manifestSha256,
        tableCount,
        totalRows,
        signed,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : say('downloadFailed'));
    } finally {
      setBusy(false);
    }
  };

  if (forbidden) {
    return <EmptyState title={say('adminOnlyTitle')} description={say('adminOnly')} />;
  }

  if (loadError && inventory === null) {
    return (
      <div className="integrations-form">
        <div className="integrations-form-card integrations-form-card-full">
          <p className="integrations-form-status" data-ok="false" role="alert">
            {loadError}
          </p>
          <div className="form-actions">
            <Button type="button" loading={retrying} loadingLabel={say('retrying')} onClick={() => void load(true)}>
              {say('retry')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (inventory === null) {
    return (
      <p className="integrations-form-status" role="status">
        {say('loading')}
      </p>
    );
  }

  if (inventory.tables.length === 0) {
    return <EmptyState title={say('emptyTitle')} description={say('emptyDescription')} />;
  }

  const selectedRows = inventory.tables.filter((table) => selected.has(table.name)).reduce((sum, table) => sum + table.rowCount, 0);

  const verifyCommand = receipt
    ? receipt.signed
      ? say('verifyCommandSigned', { file: receipt.filename })
      : say('verifyCommandUnsigned', { file: receipt.filename })
    : '';

  return (
    <div className="integrations-form">
      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <div className="integrations-form-head-meta">
            <h3>{say('heading')}</h3>
            <p className="integrations-form-note">{say('description')}</p>
          </div>
          <Badge tone={inventory.signed ? 'good' : 'neutral'} pill>
            {inventory.signed ? say('signedBadge') : say('unsignedBadge')}
          </Badge>
        </div>

        <div className="integrations-form-bar-toolbar">
          <strong>
            {say('summary', {
              selected: formatNumber(selected.size),
              total: formatNumber(inventory.tables.length),
              rows: formatNumber(selectedRows),
            })}
          </strong>
          <div className="integrations-form-actions">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy || selected.size === inventory.tables.length}
              onClick={selectAllTables}
            >
              {say('selectAll')}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy || selected.size === 0} onClick={clearSelection}>
              {say('selectNone')}
            </Button>
          </div>
        </div>

        <div className="integrations-form-list" role="group" aria-label={say('tablesLabel')}>
          {inventory.tables.map((table) => (
            <div key={table.name} className="integrations-form-list-row">
              <div className="integrations-form-actions">
                <label className="integrations-form-list-label">
                  <input type="checkbox" checked={selected.has(table.name)} disabled={busy} onChange={() => toggleTable(table.name)} />
                  <code className="integrations-form-address">{table.name}</code>
                </label>
                <code className="integrations-form-chip">{table.tenantColumn}</code>
              </div>
              <span className="integrations-form-note integrations-form-cell-num">
                {say('rowCount', { count: formatNumber(table.rowCount) })}
              </span>
            </div>
          ))}
        </div>

        {error ? (
          <p className="integrations-form-status" data-ok="false" role="alert">
            {error}
          </p>
        ) : null}

        <div className="integrations-form-head">
          <p className="integrations-form-note">{say('footerNote')}</p>
          <Button
            type="button"
            variant="primary"
            disabled={busy || selected.size === 0}
            loading={busy}
            loadingLabel={say('downloading')}
            onClick={() => void handleDownload()}
          >
            {say('download')}
          </Button>
        </div>
      </div>

      {receipt ? (
        <div className="integrations-form-card integrations-form-card-full" role="status">
          <div className="integrations-form-head">
            <div className="integrations-form-head-title">
              <h3>{say('receiptHeading')}</h3>
              <Badge tone={receipt.signed ? 'good' : 'neutral'} pill>
                {receipt.signed ? say('signedBadge') : say('unsignedBadge')}
              </Badge>
            </div>
            <span className="integrations-form-note integrations-form-cell-num">
              {say('receiptSummary', { tables: formatNumber(receipt.tableCount), rows: formatNumber(receipt.totalRows) })}
            </span>
          </div>

          <p className="integrations-form-status" data-ok="true">
            {say('downloaded')}
          </p>

          <div className="integrations-form-code-grid">
            <div className="integrations-form-code-item">
              <span className="integrations-form-code-label">{say('archiveFilenameLabel')}</span>
              <div className="integrations-form-code-field">
                <code className="integrations-form-code-value" title={receipt.filename}>
                  {receipt.filename}
                </code>
              </div>
            </div>

            <div className="integrations-form-code-item">
              <span className="integrations-form-code-label">{say('manifestShaLabel')}</span>
              <div className="integrations-form-code-field">
                <code className="integrations-form-code-value" title={receipt.manifestSha256}>
                  {receipt.manifestSha256}
                </code>
                <Button type="button" size="sm" ariaLabel={say('copySha')} onClick={() => void copyValue('sha', receipt.manifestSha256)}>
                  {copiedKey === 'sha' ? say('copied') : say('copy')}
                </Button>
              </div>
            </div>
          </div>

          <div className="integrations-form-code-item">
            <span className="integrations-form-code-label">{say('verifyCliLabel')}</span>
            <div className="integrations-form-code-field">
              <code className="integrations-form-code-value" title={verifyCommand}>
                {verifyCommand}
              </code>
              <Button type="button" size="sm" ariaLabel={say('copyCommand')} onClick={() => void copyValue('cmd', verifyCommand)}>
                {copiedKey === 'cmd' ? say('copied') : say('copy')}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
