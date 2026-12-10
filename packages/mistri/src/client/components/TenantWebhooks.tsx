/**
 * Self-serve tenant webhooks Settings room: lets tenant administrators register
 * outbound webhook endpoints, toggle active/paused status, rotate signing secrets
 * (showing each new secret once), delete endpoints, and inspect/replay recent
 * webhook deliveries over the auto-mounted `/api/tenant/webhooks` endpoints.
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
import { say } from '../copy/dashboards/components/TenantWebhooks.js';

interface TenantWebhookEndpointItem {
  readonly id: string;
  readonly tenantId: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly active: boolean;
  readonly description?: string;
  readonly secretPrefix: string;
  readonly hasPreviousSecret: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface TenantWebhookDeliveryItem {
  readonly id: string;
  readonly endpointId: string;
  readonly tenantId: string;
  readonly event: string;
  readonly status: 'delivered' | 'failed';
  readonly httpStatus: number | null;
  readonly error: string | null;
  readonly attempt: number;
  readonly createdAt: string;
}

function webhookHeaders(hasBody: boolean): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
    ...(hasBody ? { 'content-type': 'application/json' } : {}),
  };
}

async function webhookRequest<T>(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: Record<string, unknown>): Promise<T> {
  const res = await fetchServer(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: webhookHeaders(body !== undefined),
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

export function TenantWebhooks({ basePath = '/api/tenant/webhooks' }: { basePath?: string } = {}) {
  const root = basePath.replace(/\/+$/, '');
  const [endpoints, setEndpoints] = useState<TenantWebhookEndpointItem[] | null>(null);
  const [deliveries, setDeliveries] = useState<TenantWebhookDeliveryItem[]>([]);
  const [selectedEndpoint, setSelectedEndpoint] = useState<string>('');
  const [failed, setFailed] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [url, setUrl] = useState('');
  const [eventsText, setEventsText] = useState('*');
  const [description, setDescription] = useState('');
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const [epRes, delRes] = await Promise.all([
        webhookRequest<{ endpoints: TenantWebhookEndpointItem[] }>(`${root}/endpoints`, 'GET'),
        webhookRequest<{ deliveries: TenantWebhookDeliveryItem[] }>(
          `${root}/deliveries${selectedEndpoint ? `?endpointId=${encodeURIComponent(selectedEndpoint)}` : ''}`,
          'GET',
        ),
      ]);
      setEndpoints(epRes.endpoints);
      setDeliveries(delRes.deliveries);
      setFailed('');
      setForbidden(false);
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 403) {
        setForbidden(true);
        setEndpoints([]);
      } else {
        setFailed(error instanceof Error ? error.message : say('couldNotLoad'));
      }
    }
  }, [root, selectedEndpoint]);

  useEffect(() => {
    void load();
  }, [load]);

  const register = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !url.trim()) return;
    const events = eventsText
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!events.length) return;
    setBusy('add');
    setMessage('');
    setRevealedSecret(null);
    try {
      const created = await webhookRequest<{ endpoint: TenantWebhookEndpointItem; secret: string }>(`${root}/endpoints`, 'POST', {
        url: url.trim(),
        events,
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setRevealedSecret(created.secret);
      setCopied(false);
      setUrl('');
      setDescription('');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const toggleActive = async (endpoint: TenantWebhookEndpointItem) => {
    if (busy) return;
    setBusy(endpoint.id);
    setMessage('');
    try {
      await webhookRequest(`${root}/endpoints/${encodeURIComponent(endpoint.id)}`, 'PATCH', { active: !endpoint.active });
      setMessage(say('saved'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const rotate = async (endpoint: TenantWebhookEndpointItem) => {
    if (busy) return;
    setBusy(`rotate:${endpoint.id}`);
    setMessage('');
    try {
      const rotated = await webhookRequest<{ endpoint: TenantWebhookEndpointItem; secret: string }>(
        `${root}/endpoints/${encodeURIComponent(endpoint.id)}/rotate`,
        'POST',
        {},
      );
      setRevealedSecret(rotated.secret);
      setCopied(false);
      setMessage(say('rotated'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (endpoint: TenantWebhookEndpointItem) => {
    if (busy) return;
    setBusy(`remove:${endpoint.id}`);
    setMessage('');
    try {
      await webhookRequest(`${root}/endpoints/${encodeURIComponent(endpoint.id)}`, 'DELETE');
      if (selectedEndpoint === endpoint.id) setSelectedEndpoint('');
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const replay = async (delivery: TenantWebhookDeliveryItem) => {
    if (busy) return;
    setBusy(`replay:${delivery.id}`);
    setMessage('');
    try {
      await webhookRequest(`${root}/deliveries/${encodeURIComponent(delivery.id)}/replay`, 'POST', {});
      setMessage(say('replayed'));
      await load();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : say('failed'));
    } finally {
      setBusy(null);
    }
  };

  const copySecret = async () => {
    if (!revealedSecret || !navigator.clipboard) return;
    await navigator.clipboard.writeText(revealedSecret);
    setCopied(true);
  };

  if (failed) return <p className="integrations-form-status">{failed}</p>;
  if (endpoints === null) return <p className="integrations-form-status">{say('loading')}</p>;
  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;

  return (
    <div className="integrations-form">
      {revealedSecret ? (
        <div className="integrations-form-card" role="status">
          <strong>{say('secretTitle')}</strong>
          <code>{revealedSecret}</code>
          <Button type="button" onClick={() => void copySecret()}>
            {copied ? say('copied') : say('copy')}
          </Button>
        </div>
      ) : null}

      <form className="integrations-form-card" onSubmit={(event) => void register(event)}>
        <Field label={say('url')} hint={say('urlHint')}>
          <input type="url" required placeholder={say('urlPlaceholder')} value={url} onChange={(e) => setUrl(e.target.value)} />
        </Field>
        <Field label={say('events')} hint={say('eventsHint')}>
          <input type="text" required value={eventsText} onChange={(e) => setEventsText(e.target.value)} />
        </Field>
        <Field label={say('description')}>
          <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Button type="submit" disabled={busy !== null || !url.trim()}>
          {busy === 'add' ? say('adding') : say('add')}
        </Button>
      </form>

      {message ? <p className="integrations-form-status">{message}</p> : null}

      {endpoints.length === 0 ? (
        <p className="integrations-form-status">{say('none')}</p>
      ) : (
        endpoints.map((ep) => (
          <div key={ep.id} className="integrations-form-card">
            <div>
              <strong>{ep.url}</strong>
              <span> · {ep.active ? say('active') : say('paused')}</span>
            </div>
            <div>
              <code>{ep.secretPrefix}…</code> · {ep.events.join(', ')}
              {ep.description ? ` · ${ep.description}` : ''}
            </div>
            <div>
              <Button type="button" disabled={busy !== null} onClick={() => void toggleActive(ep)}>
                {ep.active ? say('pause') : say('resume')}
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => void rotate(ep)}>
                {say('rotate')}
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => setSelectedEndpoint((cur) => (cur === ep.id ? '' : ep.id))}>
                {say('deliveries')}
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => void remove(ep)}>
                {say('remove')}
              </Button>
            </div>
          </div>
        ))
      )}

      <div className="integrations-form-card">
        <h3>{say('deliveries')}</h3>
        {deliveries.length === 0 ? (
          <p className="integrations-form-status">{say('noDeliveries')}</p>
        ) : (
          deliveries.map((d) => (
            <div key={d.id}>
              <span>
                {d.event} · {d.status}
                {d.httpStatus !== null ? ` (${d.httpStatus})` : ''} · #{d.attempt} · {when(d.createdAt)}
              </span>
              <Button type="button" disabled={busy !== null} onClick={() => void replay(d)}>
                {busy === `replay:${d.id}` ? say('replaying') : say('replay')}
              </Button>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
