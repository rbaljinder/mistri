/**
 * Lazy-loaded self-service personal API keys panel for `AccountProfile.tsx`.
 * Mounted only when the App exposes an API and the caller holds at least one
 * API-eligible role (`profile.personalApiTokens === true`).
 *
 * Talks to `/api/auth/api-tokens`:
 * - `GET /api/auth/api-tokens`         → list caller's own keys + eligibleRoles
 * - `POST /api/auth/api-tokens`        → mint a new key (raw secret revealed once)
 * - `DELETE /api/auth/api-tokens/:id`  → revoke one of caller's own keys
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { roleLabel } from '@mistriwork/kit/client/roleLabels.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { say } from '../copy/account/components/AccountApiTokensPanel.js';
import './AccountApiTokensPanel.css';

interface AccountApiTokensPanelProps {
  eligibleRoles?: readonly string[];
}

interface TokenSummary {
  id: string;
  label: string;
  roles: string[];
  createdAt: string;
  expiresAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

const expiryPresets = () => [
  { seconds: 7 * 24 * 3600, label: say('expiry7Days') },
  { seconds: 30 * 24 * 3600, label: say('expiry30Days') },
  { seconds: 90 * 24 * 3600, label: say('expiry90Days') },
  { seconds: 365 * 24 * 3600, label: say('expiry365Days') },
];

function formatWhen(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatDateTime(ms) : value;
}

function parseTokens(body: unknown): { tokens: TokenSummary[]; eligibleRoles?: string[] } | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const record = body as { tokens?: unknown; eligibleRoles?: unknown };
  if (!Array.isArray(record.tokens)) return undefined;
  const tokens = record.tokens.filter((item): item is TokenSummary =>
    Boolean(
      item &&
      typeof item === 'object' &&
      typeof (item as TokenSummary).id === 'string' &&
      typeof (item as TokenSummary).label === 'string' &&
      Array.isArray((item as TokenSummary).roles),
    ),
  );
  const eligibleRoles = Array.isArray(record.eligibleRoles)
    ? record.eligibleRoles.filter((role): role is string => typeof role === 'string')
    : undefined;
  return { tokens, eligibleRoles };
}

function tokenState(token: TokenSummary): { kind: 'active' | 'expired' | 'revoked'; label: string } {
  if (token.revokedAt) return { kind: 'revoked', label: say('statusRevoked') };
  if (Date.parse(token.expiresAt) <= Date.now()) return { kind: 'expired', label: say('statusExpired') };
  return { kind: 'active', label: say('statusActive') };
}

export function AccountApiTokensPanel({ eligibleRoles = [] }: AccountApiTokensPanelProps) {
  const [tokens, setTokens] = useState<TokenSummary[] | null>(null);
  const [availableRoles, setAvailableRoles] = useState<string[]>(() => [...eligibleRoles]);
  const [selectedRoles, setSelectedRoles] = useState<string[] | null>(null);
  const [label, setLabel] = useState('');
  const [ttlSeconds, setTtlSeconds] = useState(String(30 * 24 * 3600));
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ text: string; alert: boolean } | null>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  /* Only the latest read is drawn: the first, answered after a key was made, would take it off the list again. */
  const reads = useRef(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    const read = ++reads.current;
    try {
      const res = await fetchServer('/api/auth/api-tokens', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: signal ?? AbortSignal.timeout(15_000),
      });
      const parsed = res.ok ? parseTokens(await res.json()) : undefined;
      if (signal?.aborted || read !== reads.current) return;
      if (parsed) {
        setTokens(parsed.tokens);
        if (parsed.eligibleRoles) setAvailableRoles(parsed.eligibleRoles);
      } else {
        setFeedback({ text: say('loadFailed'), alert: true });
      }
    } catch {
      if (!signal?.aborted && read === reads.current) setFeedback({ text: say('loadFailed'), alert: true });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const chosenRoles = selectedRoles ?? availableRoles;

  const toggleRole = (role: string) => {
    setSelectedRoles((prev) => {
      const current = prev ?? availableRoles;
      return current.includes(role) ? current.filter((item) => item !== role) : [...current, role];
    });
  };

  const createToken = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = label.trim();
    if (!trimmed || trimmed.length > 100) {
      setFeedback({ text: say('enterLabel'), alert: true });
      return;
    }
    if (availableRoles.length > 0 && chosenRoles.length === 0) {
      setFeedback({ text: say('selectAtLeastOneRole'), alert: true });
      return;
    }
    setBusy('create');
    setFeedback(null);
    setRevealedToken(null);
    try {
      const res = await fetchServer('/api/auth/api-tokens', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          label: trimmed,
          ttlSeconds: Number(ttlSeconds),
          ...(chosenRoles.length > 0 ? { roles: chosenRoles } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: unknown; error?: unknown };
      if (!res.ok || typeof data.token !== 'string') {
        setFeedback({
          text: typeof data.error === 'string' && data.error ? data.error : say('createFailed'),
          alert: true,
        });
        return;
      }
      setRevealedToken(data.token);
      setCopied(false);
      // A label typed for the next one while this was made is kept.
      setLabel((now) => (now === label ? '' : now));
      await load();
    } catch {
      setFeedback({ text: say('createFailed'), alert: true });
    } finally {
      setBusy(null);
    }
  };

  const revokeToken = async (token: TokenSummary) => {
    if (busy) return;
    setBusy(token.id);
    setFeedback(null);
    try {
      const res = await fetchServer(`/api/auth/api-tokens/${encodeURIComponent(token.id)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { error?: unknown };
        setFeedback({
          text: typeof data.error === 'string' && data.error ? data.error : say('revokeFailed'),
          alert: true,
        });
        return;
      }
      setFeedback({ text: say('revokedNotice'), alert: false });
      await load();
    } catch {
      setFeedback({ text: say('revokeFailed'), alert: true });
    } finally {
      setBusy(null);
    }
  };

  const copyToken = async () => {
    if (!revealedToken) return;
    try {
      await navigator.clipboard.writeText(revealedToken);
      setCopied(true);
    } catch {
      setFeedback({ text: say('common.theBrowserRefusedClipboard'), alert: true });
    }
  };

  const activeCount = tokens ? tokens.filter((t) => tokenState(t).kind === 'active').length : 0;
  const tokenPrefix = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);

  return (
    <section className="account-api-tokens" aria-labelledby="account-api-tokens-heading">
      <div className="account-api-tokens-head">
        <h3 id="account-api-tokens-heading">{say('heading')}</h3>
        {tokens && activeCount > 0 && (
          <Badge tone="neutral" pill>
            {activeCount}
          </Badge>
        )}
      </div>
      <p className="account-api-tokens-note">{say('note')}</p>

      {revealedToken && (
        <div className="account-api-tokens-reveal" role="status">
          <p>{say('revealedWarning')}</p>
          <div className="account-api-tokens-reveal-row">
            <input
              data-slot="input"
              readOnly
              value={revealedToken}
              aria-label={say('revealedInputLabel')}
              onFocus={(e) => e.target.select()}
            />
            <Button variant="secondary" size="sm" onClick={() => void copyToken()}>
              {copied ? say('copied') : say('copy')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setRevealedToken(null)}>
              {say('common.dismiss')}
            </Button>
          </div>
        </div>
      )}

      <form className="account-api-tokens-form" onSubmit={(e) => void createToken(e)} noValidate>
        <div className="account-api-tokens-fields">
          <Field label={say('labelField')}>
            <input
              data-slot="input"
              type="text"
              name="label"
              maxLength={100}
              value={label}
              placeholder={say('labelPlaceholder')}
              onChange={(e) => setLabel(e.target.value)}
              disabled={busy !== null}
              required
            />
          </Field>
          <Field label={say('expiryField')}>
            <select
              data-slot="input"
              name="ttlSeconds"
              value={ttlSeconds}
              onChange={(e) => setTtlSeconds(e.target.value)}
              disabled={busy !== null}
            >
              {expiryPresets().map((preset) => (
                <option key={preset.seconds} value={String(preset.seconds)}>
                  {preset.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        {availableRoles.length > 0 && (
          <fieldset className="account-api-tokens-roles">
            <legend>{say('rolesField')}</legend>
            {availableRoles.map((role) => (
              <label key={role} className="account-api-tokens-role-choice">
                <input type="checkbox" checked={chosenRoles.includes(role)} onChange={() => toggleRole(role)} disabled={busy !== null} />
                <span>{roleLabel(role) ?? role}</span>
              </label>
            ))}
          </fieldset>
        )}
        <div className="account-api-tokens-actions">
          <Button
            variant="secondary"
            size="sm"
            type="submit"
            loading={busy === 'create'}
            loadingLabel={say('creating')}
            disabled={busy !== null}
          >
            {say('createButton')}
          </Button>
        </div>
      </form>

      {tokens === null && !feedback?.alert && <p className="account-api-tokens-status">{say('loading')}</p>}
      {tokens && tokens.length === 0 && <p className="account-api-tokens-empty">{say('empty')}</p>}
      {tokens && tokens.length > 0 && (
        <ul className="account-api-tokens-list">
          {tokens.map((token) => {
            const state = tokenState(token);
            const rolesText = token.roles.map((r) => roleLabel(r) ?? r).join(', ');
            const meta = [
              say('metaRoles', { roles: rolesText }),
              say('metaExpires', { date: formatWhen(token.expiresAt) }),
              token.lastUsedAt ? say('metaLastUsed', { date: formatWhen(token.lastUsedAt) }) : '',
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <li key={token.id}>
                <div className="account-api-tokens-row-info">
                  <span className="account-api-tokens-row-title">
                    {token.label}
                    <code className="account-api-tokens-prefix">{tokenPrefix(token.id)}</code>
                    <Badge tone={state.kind === 'active' ? 'good' : state.kind === 'revoked' ? 'critical' : 'neutral'} pill>
                      {state.label}
                    </Badge>
                  </span>
                  <p className="account-api-tokens-meta">{meta}</p>
                </div>
                {!token.revokedAt && (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={busy === token.id}
                    loadingLabel={say('revoking')}
                    disabled={busy !== null && busy !== token.id}
                    aria-label={say('revokeNamed', { label: token.label })}
                    onClick={() => void revokeToken(token)}
                  >
                    {say('revoke')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {feedback && (
        <p className={feedback.alert ? 'account-api-tokens-alert' : 'account-api-tokens-status'} role={feedback.alert ? 'alert' : 'status'}>
          {feedback.text}
        </p>
      )}
    </section>
  );
}
