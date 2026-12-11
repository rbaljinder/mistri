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
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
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

  const load = useCallback(async () => {
    try {
      const res = await domainRequest<{ domains: TenantCustomDomainItem[] }>(root, 'GET');
      setDomains(res.domains);
      setFailed('');
      setForbidden(false);
    } catch (error) {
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
    if (!navigator.clipboard) return;
    await navigator.clipboard.writeText(value);
    setCopiedKey(key);
  };

  if (failed) return <p className="integrations-form-status">{failed}</p>;
  if (domains === null) return <p className="integrations-form-status">{say('loading')}</p>;
  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;

  return (
    <div className="integrations-form">
      <form className="integrations-form-card" onSubmit={(event) => void register(event)}>
        <Field label={say('domainLabel')} hint={say('domainHint')}>
          <input
            type="text"
            required
            placeholder={say('domainPlaceholder')}
            value={domainInput}
            onChange={(e) => setDomainInput(e.target.value)}
          />
        </Field>
        <Button type="submit" disabled={busy !== null || !domainInput.trim()}>
          {busy === 'add' ? say('adding') : say('add')}
        </Button>
      </form>

      {message ? (
        <p className="integrations-form-status" role="status">
          {message}
        </p>
      ) : null}

      {domains.length === 0 ? (
        <p className="integrations-form-status">{say('none')}</p>
      ) : (
        domains.map((item) => (
          <div key={item.domain} className="integrations-form-card">
            <div>
              <strong>{item.domain}</strong>
              <span> · {item.status === 'verified' ? say('statusVerified') : say('statusPending')}</span>
              {item.verifiedAt ? <span> · {when(item.verifiedAt)}</span> : null}
            </div>
            <div>
              <span>{say('txtHostLabel')}: </span>
              <code>{item.expectedHost}</code>{' '}
              <Button type="button" ariaLabel={say('copyHost')} onClick={() => void copyText(`host:${item.domain}`, item.expectedHost)}>
                {copiedKey === `host:${item.domain}` ? say('copied') : say('copy')}
              </Button>
            </div>
            <div>
              <span>{say('txtValueLabel')}: </span>
              <code>{item.expectedValue}</code>{' '}
              <Button type="button" ariaLabel={say('copyValue')} onClick={() => void copyText(`value:${item.domain}`, item.expectedValue)}>
                {copiedKey === `value:${item.domain}` ? say('copied') : say('copy')}
              </Button>
            </div>
            <div>
              <Button type="button" disabled={busy !== null} onClick={() => void verify(item)}>
                {busy === `verify:${item.domain}` ? say('verifying') : say('verify')}
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => void remove(item)}>
                {busy === `remove:${item.domain}` ? say('removing') : say('remove')}
              </Button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
