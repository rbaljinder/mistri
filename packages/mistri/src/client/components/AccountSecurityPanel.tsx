/**
 * Lazy-loaded account security panel for `AccountProfile.tsx`:
 * - Two-Factor Authentication (TOTP + backup codes, when `twoFactor` is enabled)
 * - Passkeys (list / register / remove, when `passkey` is enabled)
 * - Active Sessions (list / mark current / revoke individual / revoke all other)
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { AuthRefusal, post } from './authRequest.js';
import { say } from '../copy/account/components/AccountSecurityPanel.js';
import './AccountSecurityPanel.css';

interface AccountSecurityPanelProps {
  twoFactor?: boolean;
  twoFactorEnabled?: boolean;
  passkey?: boolean;
}

interface TotpSetup {
  totpURI: string;
  secret?: string;
  backupCodes: string[];
}

interface PasskeyItem {
  id: string;
  name?: string | null;
  deviceType?: string | null;
  createdAt?: string | number | null;
}

interface SessionItem {
  id: string;
  token: string;
  userAgent?: string | null;
  ipAddress?: string | null;
  createdAt?: string | number | null;
  expiresAt?: string | number | null;
}

function extractTotpSecret(uri: string): string | undefined {
  try {
    return new URL(uri).searchParams.get('secret') ?? undefined;
  } catch {
    return undefined;
  }
}

function formatWhen(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? formatDateTime(ms) : String(value);
}

function parsePasskeys(body: unknown): PasskeyItem[] | undefined {
  const list = Array.isArray(body) ? body : (body as { passkeys?: unknown } | null)?.passkeys;
  if (!Array.isArray(list)) return undefined;
  return list.filter((item): item is PasskeyItem =>
    Boolean(item && typeof item === 'object' && typeof (item as PasskeyItem).id === 'string'),
  );
}

function parseSessions(body: unknown): SessionItem[] | undefined {
  const list = Array.isArray(body) ? body : (body as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(list)) return undefined;
  return list.filter((item): item is SessionItem =>
    Boolean(item && typeof item === 'object' && typeof (item as SessionItem).token === 'string'),
  );
}

export function AccountSecurityPanel({ twoFactor = false, twoFactorEnabled = false, passkey = false }: AccountSecurityPanelProps) {
  // --- Two-Factor Authentication ---
  const [mfaEnabled, setMfaEnabled] = useState(twoFactorEnabled);
  const [mfaPassword, setMfaPassword] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaSetup, setMfaSetup] = useState<TotpSetup | null>(null);
  const [mfaBusy, setMfaBusy] = useState<'enable' | 'verify' | 'disable' | null>(null);
  const [mfaFeedback, setMfaFeedback] = useState<{ text: string; alert: boolean } | null>(null);
  const [copiedKey, setCopiedKey] = useState<'uri' | 'secret' | 'codes' | null>(null);

  useEffect(() => {
    setMfaEnabled(twoFactorEnabled);
  }, [twoFactorEnabled]);

  useEffect(() => {
    if (!copiedKey) return;
    const timer = setTimeout(() => setCopiedKey(null), 1500);
    return () => clearTimeout(timer);
  }, [copiedKey]);

  const copyValue = async (which: 'uri' | 'secret' | 'codes', value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(which);
    } catch {
      setMfaFeedback({ text: say('common.theBrowserRefusedClipboard'), alert: true });
    }
  };

  const startEnableMfa = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mfaBusy) return;
    if (!mfaPassword) {
      setMfaFeedback({ text: say('enterCurrentPassword'), alert: true });
      return;
    }
    setMfaBusy('enable');
    setMfaFeedback(null);
    try {
      const data = await post('/api/auth/two-factor/enable', { password: mfaPassword });
      const totpURI = typeof data.totpURI === 'string' ? data.totpURI : '';
      const backupCodes = Array.isArray(data.backupCodes) ? data.backupCodes.filter((c): c is string => typeof c === 'string') : [];
      setMfaSetup({ totpURI, secret: totpURI ? extractTotpSecret(totpURI) : undefined, backupCodes });
      setMfaPassword('');
      setMfaCode('');
    } catch (error) {
      setMfaFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('twoFactorFailed'),
        alert: true,
      });
    } finally {
      setMfaBusy(null);
    }
  };

  const verifyEnableMfa = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mfaBusy) return;
    const code = mfaCode.trim();
    if (!code) {
      setMfaFeedback({ text: say('enterVerificationCode'), alert: true });
      return;
    }
    setMfaBusy('verify');
    setMfaFeedback(null);
    try {
      await post('/api/auth/two-factor/verify-totp', { code });
      setMfaEnabled(true);
      setMfaSetup(null);
      setMfaCode('');
      setMfaFeedback({ text: say('twoFactorEnabledNotice'), alert: false });
    } catch (error) {
      setMfaFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('twoFactorFailed'),
        alert: true,
      });
    } finally {
      setMfaBusy(null);
    }
  };

  const disableMfa = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mfaBusy) return;
    if (!mfaPassword) {
      setMfaFeedback({ text: say('enterCurrentPassword'), alert: true });
      return;
    }
    setMfaBusy('disable');
    setMfaFeedback(null);
    try {
      await post('/api/auth/two-factor/disable', { password: mfaPassword });
      setMfaEnabled(false);
      setMfaPassword('');
      setMfaFeedback({ text: say('twoFactorDisabledNotice'), alert: false });
    } catch (error) {
      setMfaFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('twoFactorFailed'),
        alert: true,
      });
    } finally {
      setMfaBusy(null);
    }
  };

  // --- Passkeys ---
  const [passkeys, setPasskeys] = useState<PasskeyItem[] | null>(null);
  const [passkeyName, setPasskeyName] = useState('');
  const [passkeyBusy, setPasskeyBusy] = useState<string | null>(null);
  const [passkeyFeedback, setPasskeyFeedback] = useState<{ text: string; alert: boolean } | null>(null);

  /* A list read later is the newer one, whichever answers first: one asked before a passkey was added would take it off. */
  const passkeyRead = useRef(0);
  const loadPasskeys = useCallback(async (signal?: AbortSignal) => {
    const mine = ++passkeyRead.current;
    const old = () => signal?.aborted || passkeyRead.current !== mine;
    try {
      const res = await fetchServer('/api/auth/passkey/list-user-passkeys', {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal: signal ?? AbortSignal.timeout(15_000),
      });
      const parsed = res.ok ? parsePasskeys(await res.json()) : undefined;
      if (old()) return;
      if (parsed) setPasskeys(parsed);
      else setPasskeyFeedback({ text: say('passkeysLoadFailed'), alert: true });
    } catch {
      if (!old()) setPasskeyFeedback({ text: say('passkeysLoadFailed'), alert: true });
    }
  }, []);

  useEffect(() => {
    if (!passkey) return;
    const controller = new AbortController();
    void loadPasskeys(controller.signal);
    return () => controller.abort();
  }, [passkey, loadPasskeys]);

  const addPasskey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (passkeyBusy) return;
    setPasskeyBusy('add');
    setPasskeyFeedback(null);
    try {
      const { registerPasskey } = await import('./webAuthnHelper.js');
      await registerPasskey(passkeyName);
      setPasskeyName('');
      await loadPasskeys();
      setPasskeyFeedback({ text: say('passkeyAdded'), alert: false });
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const text =
        code === 'unsupported'
          ? say('passkeyUnsupported')
          : code === 'cancelled'
            ? say('passkeyCancelled')
            : error instanceof Error && error.message && error.message !== 'failed'
              ? error.message
              : say('passkeyFailed');
      setPasskeyFeedback({ text, alert: true });
    } finally {
      setPasskeyBusy(null);
    }
  };

  const deletePasskey = async (item: PasskeyItem) => {
    if (passkeyBusy) return;
    setPasskeyBusy(item.id);
    setPasskeyFeedback(null);
    try {
      await post('/api/auth/passkey/delete-passkey', { id: item.id });
      await loadPasskeys();
      setPasskeyFeedback({ text: say('passkeyRemoved'), alert: false });
    } catch (error) {
      setPasskeyFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('passkeyFailed'),
        alert: true,
      });
    } finally {
      setPasskeyBusy(null);
    }
  };

  // --- Active Sessions ---
  const [sessions, setSessions] = useState<SessionItem[] | null>(null);
  const [currentSessionRef, setCurrentSessionRef] = useState<{ id?: string; token?: string } | null>(null);
  const [sessionBusy, setSessionBusy] = useState<string | null>(null);
  const [sessionFeedback, setSessionFeedback] = useState<{ text: string; alert: boolean } | null>(null);

  const loadSessions = useCallback(async (signal?: AbortSignal) => {
    try {
      const reqSignal = signal ?? AbortSignal.timeout(15_000);
      const [listRes, currentRes] = await Promise.all([
        fetchServer('/api/auth/list-sessions', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: reqSignal }),
        fetchServer('/api/auth/get-session', { method: 'GET', credentials: 'same-origin', cache: 'no-store', signal: reqSignal }).catch(
          () => null,
        ),
      ]);
      const parsed = listRes.ok ? parseSessions(await listRes.json()) : undefined;
      let current: { id?: string; token?: string } | null = null;
      if (currentRes?.ok) {
        try {
          const data = (await currentRes.json()) as { session?: { id?: unknown; token?: unknown } } | null;
          if (data?.session) {
            current = {
              ...(typeof data.session.id === 'string' ? { id: data.session.id } : {}),
              ...(typeof data.session.token === 'string' ? { token: data.session.token } : {}),
            };
          }
        } catch {
          /* ignore */
        }
      }
      if (signal?.aborted) return;
      if (parsed) {
        setSessions(parsed);
        setCurrentSessionRef(current);
      } else {
        setSessionFeedback({ text: say('sessionsLoadFailed'), alert: true });
      }
    } catch {
      if (!signal?.aborted) setSessionFeedback({ text: say('sessionsLoadFailed'), alert: true });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadSessions(controller.signal);
    return () => controller.abort();
  }, [loadSessions]);

  const isCurrentSession = (item: SessionItem): boolean =>
    Boolean(
      currentSessionRef &&
      ((currentSessionRef.token && item.token === currentSessionRef.token) || (currentSessionRef.id && item.id === currentSessionRef.id)),
    );

  const revokeOneSession = async (item: SessionItem) => {
    if (sessionBusy) return;
    setSessionBusy(item.token);
    setSessionFeedback(null);
    try {
      await post('/api/auth/revoke-session', { token: item.token });
      setSessions((prev) => (prev ? prev.filter((s) => s.token !== item.token) : prev));
      setSessionFeedback({ text: say('sessionRevoked'), alert: false });
    } catch (error) {
      setSessionFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('sessionRevokeFailed'),
        alert: true,
      });
    } finally {
      setSessionBusy(null);
    }
  };

  const revokeOtherSessions = async () => {
    if (sessionBusy) return;
    setSessionBusy('others');
    setSessionFeedback(null);
    try {
      await post('/api/auth/revoke-other-sessions', {});
      await loadSessions();
      setSessionFeedback({ text: say('otherSessionsRevoked'), alert: false });
    } catch (error) {
      setSessionFeedback({
        text: error instanceof AuthRefusal && error.message ? error.message : say('sessionRevokeFailed'),
        alert: true,
      });
    } finally {
      setSessionBusy(null);
    }
  };

  const otherSessionCount = sessions ? sessions.filter((s) => !isCurrentSession(s)).length : 0;

  return (
    <div className="account-security">
      {twoFactor && (
        <section className="account-security-section" aria-labelledby="account-security-2fa">
          <div className="account-security-head">
            <h3 id="account-security-2fa">{say('twoFactorHeading')}</h3>
            <Badge tone={mfaEnabled ? 'good' : 'neutral'} pill>
              {mfaEnabled ? say('twoFactorActive') : say('twoFactorInactive')}
            </Badge>
          </div>
          <p className="account-security-note">{say('twoFactorNote')}</p>
          {mfaSetup ? (
            <div className="account-security-setup">
              <p className="account-security-note">{say('twoFactorSetupNote')}</p>
              {mfaSetup.totpURI && (
                <Field label={say('totpUriLabel')}>
                  <div className="account-security-copy-row">
                    <input data-slot="input" readOnly value={mfaSetup.totpURI} onFocus={(e) => e.target.select()} />
                    <Button variant="secondary" size="sm" onClick={() => void copyValue('uri', mfaSetup.totpURI)}>
                      {copiedKey === 'uri' ? say('copied') : say('copy')}
                    </Button>
                  </div>
                </Field>
              )}
              {mfaSetup.secret && (
                <Field label={say('totpSecretLabel')}>
                  <div className="account-security-copy-row">
                    <input data-slot="input" readOnly value={mfaSetup.secret} onFocus={(e) => e.target.select()} />
                    <Button variant="secondary" size="sm" onClick={() => void copyValue('secret', mfaSetup.secret!)}>
                      {copiedKey === 'secret' ? say('copied') : say('copy')}
                    </Button>
                  </div>
                </Field>
              )}
              {mfaSetup.backupCodes.length > 0 && (
                <>
                  <div className="account-security-head">
                    <strong>{say('backupCodesHeading')}</strong>
                    <Button variant="secondary" size="sm" onClick={() => void copyValue('codes', mfaSetup.backupCodes.join('\n'))}>
                      {copiedKey === 'codes' ? say('copied') : say('copyBackupCodes')}
                    </Button>
                  </div>
                  <p className="account-security-note">{say('backupCodesWarning')}</p>
                  <ul className="account-security-codes">
                    {mfaSetup.backupCodes.map((code) => (
                      <li key={code}>{code}</li>
                    ))}
                  </ul>
                </>
              )}
              <form className="account-security-form" onSubmit={(e) => void verifyEnableMfa(e)} noValidate>
                <Field label={say('verificationCode')}>
                  <input
                    data-slot="input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value)}
                    disabled={mfaBusy !== null}
                  />
                </Field>
                <div className="account-security-actions">
                  <Button
                    variant="primary"
                    size="sm"
                    type="submit"
                    loading={mfaBusy === 'verify'}
                    loadingLabel={say('verifying')}
                    disabled={mfaBusy !== null}
                  >
                    {say('verifyAndEnable')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={mfaBusy !== null}
                    onClick={() => {
                      setMfaSetup(null);
                      setMfaCode('');
                      setMfaFeedback(null);
                    }}
                  >
                    {say('cancel')}
                  </Button>
                </div>
              </form>
            </div>
          ) : mfaEnabled ? (
            <form className="account-security-form account-security-form-inline" onSubmit={(e) => void disableMfa(e)} noValidate>
              <Field label={say('currentPassword')}>
                <input
                  data-slot="input"
                  type="password"
                  autoComplete="current-password"
                  value={mfaPassword}
                  onChange={(e) => setMfaPassword(e.target.value)}
                  disabled={mfaBusy !== null}
                />
              </Field>
              <div className="account-security-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  type="submit"
                  loading={mfaBusy === 'disable'}
                  loadingLabel={say('disabling')}
                  disabled={mfaBusy !== null}
                >
                  {say('disableTwoFactor')}
                </Button>
              </div>
            </form>
          ) : (
            <form className="account-security-form account-security-form-inline" onSubmit={(e) => void startEnableMfa(e)} noValidate>
              <Field label={say('currentPassword')}>
                <input
                  data-slot="input"
                  type="password"
                  autoComplete="current-password"
                  value={mfaPassword}
                  onChange={(e) => setMfaPassword(e.target.value)}
                  disabled={mfaBusy !== null}
                />
              </Field>
              <div className="account-security-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  type="submit"
                  loading={mfaBusy === 'enable'}
                  loadingLabel={say('enabling')}
                  disabled={mfaBusy !== null}
                >
                  {say('enableTwoFactor')}
                </Button>
              </div>
            </form>
          )}
          {mfaFeedback && (
            <p
              className={mfaFeedback.alert ? 'account-security-alert' : 'account-security-status'}
              role={mfaFeedback.alert ? 'alert' : 'status'}
            >
              {mfaFeedback.text}
            </p>
          )}
        </section>
      )}

      {passkey && (
        <section className="account-security-section" aria-labelledby="account-security-passkeys">
          <div className="account-security-head">
            <h3 id="account-security-passkeys">{say('passkeysHeading')}</h3>
            {passkeys && passkeys.length > 0 && (
              <Badge tone="neutral" pill>
                {passkeys.length}
              </Badge>
            )}
          </div>
          <p className="account-security-note">{say('passkeysNote')}</p>
          <form className="account-security-form account-security-form-inline" onSubmit={(e) => void addPasskey(e)} noValidate>
            <Field label={say('passkeyNameLabel')}>
              <input
                data-slot="input"
                type="text"
                value={passkeyName}
                placeholder={say('passkeyNamePlaceholder')}
                onChange={(e) => setPasskeyName(e.target.value)}
                disabled={passkeyBusy !== null}
              />
            </Field>
            <div className="account-security-actions">
              <Button
                variant="secondary"
                size="sm"
                type="submit"
                loading={passkeyBusy === 'add'}
                loadingLabel={say('addingPasskey')}
                disabled={passkeyBusy !== null}
              >
                {say('addPasskey')}
              </Button>
            </div>
          </form>
          {passkeys === null && !passkeyFeedback?.alert && <p className="account-security-status">{say('loadingPasskeys')}</p>}
          {passkeys && passkeys.length === 0 && <p className="account-security-empty">{say('noPasskeys')}</p>}
          {passkeys && passkeys.length > 0 && (
            <ul className="account-security-list">
              {passkeys.map((item) => {
                const label = item.name?.trim() || say('unnamedPasskey');
                const meta = [item.deviceType, formatWhen(item.createdAt)].filter(Boolean).join(' · ');
                return (
                  <li key={item.id}>
                    <div className="account-security-row-info">
                      <span className="account-security-row-title">{label}</span>
                      {meta && <p className="account-security-row-meta">{meta}</p>}
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={passkeyBusy === item.id}
                      loadingLabel={say('removingPasskey')}
                      disabled={passkeyBusy !== null && passkeyBusy !== item.id}
                      aria-label={say('removeNamedPasskey', { name: label })}
                      onClick={() => void deletePasskey(item)}
                    >
                      {say('removePasskey')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          {passkeyFeedback && (
            <p
              className={passkeyFeedback.alert ? 'account-security-alert' : 'account-security-status'}
              role={passkeyFeedback.alert ? 'alert' : 'status'}
            >
              {passkeyFeedback.text}
            </p>
          )}
        </section>
      )}

      <section className="account-security-section" aria-labelledby="account-security-sessions">
        <div className="account-security-head">
          <h3 id="account-security-sessions">{say('sessionsHeading')}</h3>
          {otherSessionCount > 0 && (
            <Button
              variant="secondary"
              size="sm"
              loading={sessionBusy === 'others'}
              loadingLabel={say('revokingOtherSessions')}
              disabled={sessionBusy !== null && sessionBusy !== 'others'}
              onClick={() => void revokeOtherSessions()}
            >
              {say('revokeOtherSessions')}
            </Button>
          )}
        </div>
        <p className="account-security-note">{say('sessionsNote')}</p>
        {sessions === null && !sessionFeedback?.alert && <p className="account-security-status">{say('loadingSessions')}</p>}
        {sessions && sessions.length === 0 && <p className="account-security-empty">{say('noSessions')}</p>}
        {sessions && sessions.length > 0 && (
          <ul className="account-security-list">
            {sessions.map((item) => {
              const current = isCurrentSession(item);
              const expiry = formatWhen(item.expiresAt);
              const meta = [item.ipAddress, expiry ? say('sessionExpires', { date: expiry }) : ''].filter(Boolean).join(' · ');
              return (
                <li key={item.id || item.token} data-current={current ? 'true' : undefined}>
                  <div className="account-security-row-info">
                    <span className="account-security-row-title">
                      {item.userAgent?.trim() || say('unknownDevice')}
                      {current && (
                        <Badge tone="good" pill>
                          {say('currentSession')}
                        </Badge>
                      )}
                    </span>
                    {meta && <p className="account-security-row-meta">{meta}</p>}
                  </div>
                  {!current && (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={sessionBusy === item.token}
                      loadingLabel={say('revokingSession')}
                      disabled={sessionBusy !== null && sessionBusy !== item.token}
                      onClick={() => void revokeOneSession(item)}
                    >
                      {say('revokeSession')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {sessionFeedback && (
          <p
            className={sessionFeedback.alert ? 'account-security-alert' : 'account-security-status'}
            role={sessionFeedback.alert ? 'alert' : 'status'}
          >
            {sessionFeedback.text}
          </p>
        )}
      </section>
    </div>
  );
}
