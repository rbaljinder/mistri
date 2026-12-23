/**
 * Self-serve tenant webhooks Settings room: lets tenant administrators register
 * outbound webhook endpoints, toggle active/paused status, rotate signing secrets
 * (showing each new secret once), delete endpoints, and inspect/replay recent
 * webhook deliveries over the auto-mounted `/api/tenant/webhooks` endpoints.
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

  /* A load reads the endpoint chosen as it starts, not as the one that asked for it was drawn, and an answer another
     load has been asked for since is left alone. */
  const chosen = useRef(selectedEndpoint);
  chosen.current = selectedEndpoint;
  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++loads.current;
    const endpoint = chosen.current;
    try {
      const [epRes, delRes] = await Promise.all([
        webhookRequest<{ endpoints: TenantWebhookEndpointItem[] }>(`${root}/endpoints`, 'GET'),
        webhookRequest<{ deliveries: TenantWebhookDeliveryItem[] }>(
          `${root}/deliveries${endpoint ? `?endpointId=${encodeURIComponent(endpoint)}` : ''}`,
          'GET',
        ),
      ]);
      if (mine !== loads.current) return;
      setEndpoints(epRes.endpoints);
      setDeliveries(delRes.deliveries);
      setFailed('');
      setForbidden(false);
    } catch (error) {
      if (mine !== loads.current) return;
      const status = (error as { status?: number }).status;
      if (status === 403) {
        setForbidden(true);
        setEndpoints([]);
      } else {
        setFailed(error instanceof Error ? error.message : say('couldNotLoad'));
      }
    }
  }, [root]);

  useEffect(() => {
    void load();
  }, [load, selectedEndpoint]);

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
      if (selectedEndpoint === endpoint.id) {
        chosen.current = '';
        setSelectedEndpoint('');
      }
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
    if (!revealedSecret) return;
    try {
      await navigator.clipboard.writeText(revealedSecret);
      setCopied(true);
    } catch {
      setMessage(say('common.theBrowserRefusedClipboard'));
    }
  };

  /* What is here stays when reading it again fails: the change it followed was made, and a secret is shown only once. */
  if (failed && endpoints === null) return <p className="integrations-form-status">{failed}</p>;
  if (endpoints === null) return <p className="integrations-form-status">{say('loading')}</p>;
  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;

  const selectedEndpointItem = selectedEndpoint ? endpoints.find((ep) => ep.id === selectedEndpoint) : undefined;
  const formatDeliveryStatus = (delivery: TenantWebhookDeliveryItem) => {
    const label = delivery.status === 'delivered' ? say('statusDelivered') : say('statusFailed');
    return delivery.httpStatus !== null ? say('statusWithCode', { code: delivery.httpStatus, status: label }) : label;
  };

  return (
    <div className="integrations-form">
      {revealedSecret ? (
        <div className="integrations-form-card integrations-form-card-full" role="status">
          <strong>{say('secretTitle')}</strong>
          <div className="integrations-form-code-field">
            <code className="integrations-form-code-value" title={revealedSecret}>
              {revealedSecret}
            </code>
            <Button type="button" size="sm" onClick={() => void copySecret()}>
              {copied ? say('copied') : say('copy')}
            </Button>
          </div>
        </div>
      ) : null}

      <form className="integrations-form-card" onSubmit={(event) => void register(event)}>
        <div className="integrations-form-head-meta">
          <h3>{say('add')}</h3>
          <p className="integrations-form-note">{say('addNote')}</p>
        </div>
        <TextField
          label={say('url')}
          hint={say('urlHint')}
          type="url"
          required
          placeholder={say('urlPlaceholder')}
          value={url}
          disabled={busy !== null}
          onValueChange={setUrl}
        />
        <TextField
          label={say('events')}
          hint={say('eventsHint')}
          required
          value={eventsText}
          disabled={busy !== null}
          onValueChange={setEventsText}
        />
        <TextField
          label={say('description')}
          placeholder={say('descriptionPlaceholder')}
          value={description}
          disabled={busy !== null}
          onValueChange={setDescription}
        />
        <div className="form-actions">
          <Button
            type="submit"
            variant="primary"
            disabled={busy !== null || !url.trim()}
            loading={busy === 'add'}
            loadingLabel={say('adding')}
          >
            {say('add')}
          </Button>
        </div>
      </form>

      <div className="integrations-form-stack">
        {message ? <p className="integrations-form-status">{message}</p> : null}
        {failed ? (
          <p className="integrations-form-status" role="alert">
            {failed}
          </p>
        ) : null}

        {endpoints.length === 0 ? (
          <div className="integrations-form-card">
            <p className="integrations-form-note">{say('none')}</p>
          </div>
        ) : (
          endpoints.map((ep) => (
            <div key={ep.id} className="integrations-form-card">
              <div className="integrations-form-head">
                <div className="integrations-form-head-meta">
                  <strong className="integrations-form-address integrations-form-cell-wrap">{ep.url}</strong>
                  {ep.description ? <p className="integrations-form-note">{ep.description}</p> : null}
                </div>
                <Badge tone={ep.active ? 'good' : 'neutral'} pill>
                  {ep.active ? say('active') : say('paused')}
                </Badge>
              </div>
              <div className="integrations-form-chips">
                <code className="integrations-form-chip">{`${ep.secretPrefix}…`}</code>
                {ep.events.map((ev) => (
                  <code key={ev} className="integrations-form-chip">
                    {ev}
                  </code>
                ))}
              </div>
              <div className="integrations-form-actions">
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => void toggleActive(ep)}>
                  {ep.active ? say('pause') : say('resume')}
                </Button>
                <Button type="button" size="sm" disabled={busy !== null} onClick={() => void rotate(ep)}>
                  {say('rotate')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedEndpoint === ep.id ? 'soft' : 'secondary'}
                  aria-pressed={selectedEndpoint === ep.id}
                  disabled={busy !== null}
                  onClick={() => setSelectedEndpoint((cur) => (cur === ep.id ? '' : ep.id))}
                >
                  {say('deliveriesButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger-soft"
                  className="integrations-form-actions-end"
                  disabled={busy !== null}
                  onClick={() => void remove(ep)}
                >
                  {say('remove')}
                </Button>
              </div>
            </div>
          ))
        )}
      </div>

      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <h3>{say('deliveries')}</h3>
          {selectedEndpointItem ? (
            <code className="integrations-form-chip">{selectedEndpointItem.url.replace(/^https?:\/\//, '')}</code>
          ) : null}
        </div>
        {deliveries.length === 0 ? (
          <p className="integrations-form-note">{say('noDeliveries')}</p>
        ) : (
          <div className="integrations-form-table-wrap">
            <table className="integrations-form-table" aria-label={say('deliveries')}>
              <thead>
                <tr>
                  <th scope="col">{say('colEvent')}</th>
                  <th scope="col">{say('colStatus')}</th>
                  <th scope="col">{say('colAttempt')}</th>
                  <th scope="col">{say('colTimestamp')}</th>
                  <th scope="col" className="integrations-form-cell-actions">
                    {say('colActions')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d) => (
                  <tr key={d.id}>
                    <td className="integrations-form-cell-mono">
                      <strong>{d.event}</strong>
                    </td>
                    <td className="integrations-form-cell-nowrap">
                      <Badge tone={d.status === 'delivered' ? 'good' : 'critical'} pill>
                        {formatDeliveryStatus(d)}
                      </Badge>
                    </td>
                    <td className="integrations-form-cell-num">{say('attemptNumber', { attempt: d.attempt })}</td>
                    <td className="integrations-form-cell-nowrap">
                      <time dateTime={d.createdAt}>{when(d.createdAt)}</time>
                    </td>
                    <td className="integrations-form-cell-actions">
                      <Button type="button" size="sm" disabled={busy !== null} onClick={() => void replay(d)}>
                        {busy === `replay:${d.id}` ? say('replaying') : say('replay')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
