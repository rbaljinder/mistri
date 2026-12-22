/**
 * A member's API tokens in their tenant, over the routes the tenant's lease
 * already answers (/api/tokens, /issue, /revoke in tenantHttp.ts). The lease
 * names the membership a token binds; the server decides what is listed — a
 * member's own tokens, and for the tenant's administrator the others' that are
 * no wider than theirs — and refuses anything wider. A new token's secret is
 * shown once, when it is made, and never again.
 *
 * An administrator is also offered a service token (`api.service`): it acts
 * for the tenant under a service role no person holds, so it is made with that
 * role alone, and outlives the member who made it.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '@mistriwork/kit/client/core.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { roleName } from '../tenantNames.js';
import { Modal } from '@mistriwork/ui/Modal.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import './TenantApiTokens.css';
import { say } from '../copy/tenancy/components/TenantApiTokens.js';

interface Token {
  id: string;
  label: string;
  roles: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  mine: boolean;
  /** A service token's role; absent for a member's token. */
  service?: string;
}
interface Listing {
  tokens: Token[];
  /** `service` is offered to the tenant's administrator alone. */
  choices: { roles: string[]; maxDays: number; service?: { roles: string[]; label: string } };
}
type Reply = Record<string, unknown> & { error?: string };

const when = (value: string) => {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
};
const stateOf = (token: Token): { label: string; tone: 'good' | 'critical' | 'warning' } =>
  token.revokedAt
    ? { label: say('revoked'), tone: 'critical' }
    : Date.parse(token.expiresAt) <= Date.now()
      ? { label: say('expired'), tone: 'warning' }
      : { label: say('active'), tone: 'good' };

export function TenantApiTokens({ onClose }: { onClose: () => void }) {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [label, setLabel] = useState('');
  const [roles, setRoles] = useState<string[] | null>(null);
  const [kind, setKind] = useState<'member' | 'service' | null>(null);
  const [serviceRole, setServiceRole] = useState<string | null>(null);
  const [days, setDays] = useState('90');
  const [busy, setBusy] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  /* Only the latest read is drawn: the first, answered after a token was made, would take it off the list again.
     `refusal` is what the press before it was refused with, which the fresh list does not answer. */
  const reads = useRef(0);
  const load = useCallback(async (refusal?: string) => {
    const read = ++reads.current;
    let failed: string | undefined;
    let got: Reply | undefined;
    try {
      got = (await api('/api/tokens', {})) as Reply;
      failed = got.error;
    } catch {
      failed = say('failed');
    }
    if (read !== reads.current) return;
    if (got && !failed) setListing(got as unknown as Listing);
    setError(refusal ?? failed);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const chosen = roles ?? listing?.choices.roles ?? [];
  const service = listing?.choices.service;
  // An administrator who holds no API role can still make a service token, so that is where the form starts for them.
  const making = kind ?? (service && !listing?.choices.roles.length ? 'service' : 'member');
  const role = serviceRole ?? service?.roles[0];
  const ready = making === 'service' ? Boolean(role) : chosen.length > 0;
  const make = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !label.trim() || !ready) return;
    setBusy('make');
    setSecret(null);
    try {
      const body =
        making === 'service'
          ? { label: label.trim(), service: role, days: Number(days) }
          : { label: label.trim(), roles: chosen, days: Number(days) };
      const got = (await api('/api/tokens/issue', body)) as Reply;
      if (got.error) setError(got.error);
      else {
        setSecret(String(got.token));
        setCopied(false);
        // A label typed for the next one while this was made is kept.
        setLabel((now) => (now === label ? '' : now));
        await load();
      }
    } catch {
      setError(say('failed'));
    } finally {
      setBusy(null);
    }
  };
  const revoke = async (id: string) => {
    if (busy) return;
    setBusy(id);
    try {
      const got = (await api('/api/tokens/revoke', { id })) as Reply;
      await load(got.error);
    } catch {
      setError(say('failed'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Modal className="api-tokens" ariaLabel={say('title')} fullscreen="mobile" onClose={onClose}>
      <header>
        <h2>{say('title')}</h2>
        <Button variant="ghost" size="sm" ariaLabel={say('close')} onClick={onClose}>
          ×
        </Button>
      </header>
      <p className="note">{say('note')}</p>
      {error && <p role="alert">{error}</p>}
      {!listing && !error && <p role="status">{say('loading')}</p>}
      {secret && (
        <div className="api-tokens-secret" role="status">
          <p>{say('madeOnce')}</p>
          <div>
            <input data-slot="input" readOnly value={secret} aria-label={say('title')} onFocus={(event) => event.target.select()} />
            <Button
              size="sm"
              onClick={() => {
                Promise.resolve()
                  .then(() => navigator.clipboard.writeText(secret))
                  .then(
                    () => setCopied(true),
                    () => setError(say('common.theBrowserRefusedClipboard')),
                  );
              }}
            >
              {copied ? say('copied') : say('copy')}
            </Button>
          </div>
        </div>
      )}
      {listing && !listing.tokens.length && <p role="status">{say('none')}</p>}
      {listing && listing.tokens.length > 0 && (
        <div className="api-tokens-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">{say('label')}</th>
                <th scope="col">{say('roles')}</th>
                <th scope="col">{say('expires')}</th>
                <th scope="col">{say('state')}</th>
                <th scope="col">
                  <span className="visually-hidden">{say('revoke')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {listing.tokens.map((token) => {
                const status = stateOf(token);
                return (
                  <tr key={token.id}>
                    <td>
                      <bdi className="api-tokens-label">{token.label}</bdi>
                      {token.service !== undefined ? (
                        <span className="api-tokens-dim"> · {say('serviceKind')}</span>
                      ) : (
                        !token.mine && <span className="api-tokens-dim"> · {say('someoneElse')}</span>
                      )}
                    </td>
                    <td>{token.service !== undefined ? roleName(token.service) : token.roles.map(roleName).join(', ')}</td>
                    <td className="api-tokens-dim">{when(token.expiresAt)}</td>
                    <td>
                      <Badge dot pill tone={status.tone}>
                        {status.label}
                      </Badge>
                    </td>
                    <td>
                      {!token.revokedAt && (
                        <Button
                          variant="danger-soft"
                          size="sm"
                          loading={busy === token.id}
                          loadingLabel={say('revoking')}
                          onClick={() => void revoke(token.id)}
                        >
                          {say('revoke')}
                        </Button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {listing && (
        <form className="api-tokens-make" onSubmit={(event) => void make(event)}>
          <h3>{say('make')}</h3>
          {!listing.choices.roles.length && !service ? (
            <p className="note">{say('noRoles')}</p>
          ) : (
            <>
              {service && (
                <Field label={say('kind')} size="sm" group>
                  {(control) => (
                    <div className="api-tokens-roles" {...control} role="radiogroup">
                      {listing.choices.roles.length > 0 && (
                        <label>
                          <input type="radio" name="api-token-kind" checked={making === 'member'} onChange={() => setKind('member')} />
                          {say('asMember')}
                        </label>
                      )}
                      <label>
                        <input type="radio" name="api-token-kind" checked={making === 'service'} onChange={() => setKind('service')} />
                        {say('asService')}
                      </label>
                    </div>
                  )}
                </Field>
              )}
              {service && making === 'service' && <p className="note">{say('serviceNote', { name: service.label })}</p>}
              <div className="api-tokens-pair">
                <Field label={say('label')} hint={say('labelHint')} size="sm" required>
                  <input data-slot="input" value={label} maxLength={200} onChange={(event) => setLabel(event.target.value)} />
                </Field>
                <Field label={say('days')} hint={say('daysHint', { most: listing.choices.maxDays })} size="sm">
                  <input
                    data-slot="input"
                    className="api-tokens-days"
                    type="number"
                    min={1}
                    max={listing.choices.maxDays}
                    value={days}
                    onChange={(event) => setDays(event.target.value)}
                  />
                </Field>
              </div>
              {service && making === 'service' && service.roles.length > 1 && (
                <Field label={say('serviceRole')} size="sm" group>
                  {(control) => (
                    <div className="api-tokens-roles" {...control} role="radiogroup">
                      {service.roles.map((each) => (
                        <label key={each}>
                          <input type="radio" name="api-token-service-role" checked={role === each} onChange={() => setServiceRole(each)} />
                          {roleName(each)}
                        </label>
                      ))}
                    </div>
                  )}
                </Field>
              )}
              {making === 'member' && listing.choices.roles.length > 1 && (
                <Field label={say('roles')} size="sm" group>
                  {(control) => (
                    <div className="api-tokens-roles" {...control} role="group">
                      {listing.choices.roles.map((role) => (
                        <label key={role}>
                          <input
                            type="checkbox"
                            checked={chosen.includes(role)}
                            onChange={(event) =>
                              setRoles(event.target.checked ? [...chosen, role] : chosen.filter((each) => each !== role))
                            }
                          />
                          {roleName(role)}
                        </label>
                      ))}
                    </div>
                  )}
                </Field>
              )}
              <div className="api-tokens-actions">
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  loading={busy === 'make'}
                  loadingLabel={say('creating')}
                  disabled={!label.trim() || !ready}
                >
                  {say('create')}
                </Button>
              </div>
            </>
          )}
        </form>
      )}
    </Modal>
  );
}
