/**
 * Self-serve tenant custom domains Settings room: lets tenant administrators
 * register custom domain hostnames, inspect and copy the required DNS TXT
 * ownership record (`_mistri-verify.<domain>` -> `mistri-verify=<token>`),
 * trigger DNS verification, and remove domains over the auto-mounted
 * `/api/tenant/custom-domains` endpoints.
 *
 * Reuses `IntegrationsForm.css` and `@mistriwork/ui` primitives so zero new CSS
 * bytes are added to the client bundle.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import { say } from '../copy/dashboards/components/TenantCustomDomains.js';

interface TenantCustomDomainItem {
  readonly domain: string;
  readonly tenantId: string;
  readonly status: 'pending' | 'verified';
  readonly expectedHost: string;
  readonly expectedValue: string;
  readonly createdAt: string;
  readonly verifiedAt: string | null;
}

interface VerifyResponse {
  readonly verified: boolean;
  readonly record: TenantCustomDomainItem;
  readonly expectedHost: string;
  readonly expectedValue: string;
  readonly reason?: string;
}

function domainHeaders(hasBody: boolean): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
  };
}

async function domainRequest<T>(path: string, method: 'GET' | 'POST' | 'DELETE', body?: Record<string, unknown>): Promise<T> {
  const res = await fetchServer(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: domainHeaders(body !== undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await res.json()) as Record<string, unknown>;
  } catch {
    /* Status code carries the error when body is empty. */
  }
  if (!res.ok) {
    const message = typeof parsed.error === 'string' ? parsed.error : say('failed');
    throw Object.assign(new Error(message), { status: res.status, code: parsed.code });
  }
  return parsed as T;
}

const when = (value: string): string => {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
};

export function TenantCustomDomains({ basePath = '/api/tenant/custom-domains' }: { basePath?: string } = {}) {
  const root = basePath.replace(/\/+$/, '');
  const [domains, setDomains] = useState<TenantCustomDomainItem[] | null>(null);
  const [failed, setFailed] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [domainInput, setDomainInput] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  /* Only the latest read is drawn: the first, answered after a domain was added, would take it off the list again. */
  const reads = useRef(0);
  const load = useCallback(async () => {
    const read = ++reads.current;
    try {
      const res = await domainRequest<{ domains: TenantCustomDomainItem[] }>(root, 'GET');
      if (read !== reads.current) return;
      setDomains(res.domains);
      setFailed('');
      setForbidden(false);
    } catch (error) {
      if (read !== reads.current) return;
      const status = (error as { status?: number }).status;
      if (status === 403) {
        setForbidden(true);
        setDomains([]);
      } else {
        setFailed(error instanceof Error ? error.message : say('couldNotLoad'));
      }
    }
  }, [root]);

  useEffect(() => {
    void load();
  }, [load]);

  const register = async (event: FormEvent) => {
    event.preventDefault();
    const candidate = domainInput.trim();
    if (busy || !candidate) return;
    setBusy('add');
    setMessage('');
    try {
      await domainRequest(root, 'POST', { domain: candidate });
      setDomainInput('');
      setMessage(say('added'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const verify = async (item: TenantCustomDomainItem) => {
    if (busy) return;
    setBusy(`verify:${item.domain}`);
    setMessage('');
    try {
      const result = await domainRequest<VerifyResponse>(`${root}/${encodeURIComponent(item.domain)}/verify`, 'POST');
      setMessage(result.verified ? say('verifiedNotice') : (result.reason ?? say('notVerifiedYet')));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: TenantCustomDomainItem) => {
    if (busy) return;
    setBusy(`remove:${item.domain}`);
    setMessage('');
    try {
      await domainRequest(`${root}/${encodeURIComponent(item.domain)}`, 'DELETE');
      setMessage(say('removed'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
    } catch {
      setMessage(say('common.theBrowserRefusedClipboard'));
    }
  };

  /* What is here stays when reading it again fails: the change it followed was made. */
  if (failed && domains === null) return <p className="integrations-form-status">{failed}</p>;
  if (domains === null) return <p className="integrations-form-status">{say('loading')}</p>;
  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;

  return (
    <div className="integrations-form">
      <form className="integrations-form-card integrations-form-card-full" onSubmit={(event) => void register(event)}>
        <TextField
          label={say('domainLabel')}
          hint={say('domainHint')}
          required
          placeholder={say('domainPlaceholder')}
          value={domainInput}
          disabled={busy !== null}
          onValueChange={setDomainInput}
        />
        <div className="form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy !== null || !domainInput.trim()}
            loading={busy === 'add'}
            loadingLabel={say('adding')}
          >
            {say('add')}
          </Button>
        </div>
      </form>

      {message ? (
        <p className="integrations-form-status" role="status">
          {message}
        </p>
      ) : null}

      {failed ? (
        <p className="integrations-form-status" role="alert">
          {failed}
        </p>
      ) : null}

      {domains.length === 0 ? (
        <div className="integrations-form-card integrations-form-card-full">
          <p className="integrations-form-note">{say('none')}</p>
        </div>
      ) : (
        domains.map((item) => (
          <div key={item.domain} className="integrations-form-card integrations-form-card-full">
            <div className="integrations-form-head">
              <div className="integrations-form-head-meta">
                <div className="integrations-form-head-title">
                  <strong className="integrations-form-address integrations-form-cell-wrap">{item.domain}</strong>
                  <Badge tone={item.status === 'verified' ? 'good' : 'warning'} pill>
                    {item.status === 'verified' ? say('statusVerified') : say('statusPending')}
                  </Badge>
                </div>
                {item.verifiedAt ? <p className="integrations-form-note">{when(item.verifiedAt)}</p> : null}
              </div>
              <div className="integrations-form-actions">
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => void verify(item)}>
                  {busy === `verify:${item.domain}` ? say('verifying') : say('verify')}
                </Button>
                <Button type="button" size="sm" variant="danger-soft" disabled={busy !== null} onClick={() => void remove(item)}>
                  {busy === `remove:${item.domain}` ? say('removing') : say('remove')}
                </Button>
              </div>
            </div>

            <div className="integrations-form-code-grid">
              <div className="integrations-form-code-item">
                <span className="integrations-form-code-label">{say('txtHostLabel')}</span>
                <div className="integrations-form-code-field">
                  <code className="integrations-form-code-value" title={item.expectedHost}>
                    {item.expectedHost}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    ariaLabel={say('copyHost')}
                    onClick={() => void copyText(`host:${item.domain}`, item.expectedHost)}
                  >
                    {copiedKey === `host:${item.domain}` ? say('copied') : say('copy')}
                  </Button>
                </div>
              </div>
              <div className="integrations-form-code-item">
                <span className="integrations-form-code-label">{say('txtValueLabel')}</span>
                <div className="integrations-form-code-field">
                  <code className="integrations-form-code-value" title={item.expectedValue}>
                    {item.expectedValue}
                  </code>
                  <Button
                    type="button"
                    size="sm"
                    ariaLabel={say('copyValue')}
                    onClick={() => void copyText(`value:${item.domain}`, item.expectedValue)}
                  >
                    {copiedKey === `value:${item.domain}` ? say('copied') : say('copy')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
