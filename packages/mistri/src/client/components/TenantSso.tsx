/**
 * Self-serve tenant SSO (SAML 2.0 / OpenID Connect) and SCIM 2.0 provisioning
 * Settings room: lets tenant administrators inspect and copy Service Provider
 * metadata URLs, configure and test SAML 2.0 or OIDC identity providers, and
 * generate, rotate, or revoke SCIM bearer tokens (displaying each new token
 * once) over `/api/tenant/sso` and `/api/tenant/scim`.
 *
 * Reuses `IntegrationsForm.css` and `@mistriwork/ui` primitives so zero new CSS
 * bytes are added to the client bundle.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatDateTime } from '@mistriwork/kit/client/locale.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Field } from '@mistriwork/ui/Field.js';
import { Badge } from '@mistriwork/ui/HeroBlocks.js';
import { Select } from '@mistriwork/ui/Select.js';
import { Switch } from '@mistriwork/ui/Switch.js';
import { TextArea } from '@mistriwork/ui/TextArea.js';
import { TextField } from '@mistriwork/ui/TextField.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import { say } from '../copy/dashboards/components/TenantSso.js';

type SsoKind = 'saml' | 'oidc';

interface ServiceProviderInfo {
  readonly acsUrl: string;
  readonly entityId: string;
  readonly callbackUrl: string;
}

type ProviderConfig =
  | {
      readonly kind: 'saml';
      readonly displayName: string;
      readonly enabled: boolean;
      readonly domains: readonly string[];
      readonly idpEntityId: string;
      readonly ssoUrl: string;
      readonly certificatePem?: string;
      readonly metadataUrl?: string;
    }
  | {
      readonly kind: 'oidc';
      readonly displayName: string;
      readonly enabled: boolean;
      readonly domains: readonly string[];
      readonly issuer: string;
      readonly clientId: string;
      readonly hasClientSecret: boolean;
      readonly discoveryUrl?: string;
    };

interface ScimConfig {
  readonly enabled: boolean;
  readonly endpointUrl: string;
  readonly hasToken: boolean;
  readonly tokenPrefix: string | null;
  readonly rotatedAt: string | null;
  readonly domains: readonly string[];
}

interface SsoSnapshot {
  readonly tenantId?: string;
  readonly sp: ServiceProviderInfo;
  readonly provider: ProviderConfig | null;
  readonly scim: ScimConfig;
}

interface SsoCheckResult {
  readonly id: string;
  readonly label: string;
  readonly ok: boolean;
  readonly detail: string;
}

interface SsoTestReply {
  readonly ok: boolean;
  readonly checks: readonly SsoCheckResult[];
}

interface RotateTokenReply {
  readonly token: string;
  readonly tokenPrefix: string;
  readonly rotatedAt: string;
  readonly endpointUrl: string;
}

function ssoHeaders(writing: boolean): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
    ...(writing ? { 'content-type': 'application/json' } : {}),
  };
}

async function ssoRequest<T>(path: string, method: 'GET' | 'POST' | 'DELETE', body?: Record<string, unknown>): Promise<T> {
  const writing = method !== 'GET';
  const res = await fetchServer(path, {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: ssoHeaders(writing),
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

function formatWhen(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
}

function parseDomainsInput(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

/** Self-serve Settings UI for configuring tenant SAML 2.0 / OIDC SSO and SCIM 2.0 provisioning. */
export function TenantSso({
  ssoBasePath = '/api/tenant/sso',
  scimBasePath = '/api/tenant/scim',
}: {
  ssoBasePath?: string;
  scimBasePath?: string;
} = {}) {
  const ssoRoot = ssoBasePath.replace(/\/+$/, '') || '/api/tenant/sso';
  const scimRoot = scimBasePath.replace(/\/+$/, '') || '/api/tenant/scim';

  const [snapshot, setSnapshot] = useState<SsoSnapshot | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retrying, setRetrying] = useState(false);

  // Form state
  const [kind, setKind] = useState<SsoKind>('saml');
  const [enabled, setEnabled] = useState(true);
  const [displayName, setDisplayName] = useState('');
  const [domainsText, setDomainsText] = useState('');
  const [idpEntityId, setIdpEntityId] = useState('');
  const [ssoUrl, setSsoUrl] = useState('');
  const [metadataUrl, setMetadataUrl] = useState('');
  const [certificatePem, setCertificatePem] = useState('');
  const [issuer, setIssuer] = useState('');
  const [discoveryUrl, setDiscoveryUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');

  // Action & feedback state
  const [busy, setBusy] = useState<string | null>(null);
  const [providerStatus, setProviderStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [testResult, setTestResult] = useState<SsoTestReply | null>(null);
  const [scimStatus, setScimStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const hydrateForm = useCallback((provider: ProviderConfig | null) => {
    if (!provider) {
      setKind('saml');
      setEnabled(true);
      setDisplayName('');
      setDomainsText('');
      setIdpEntityId('');
      setSsoUrl('');
      setMetadataUrl('');
      setCertificatePem('');
      setIssuer('');
      setDiscoveryUrl('');
      setClientId('');
      setClientSecret('');
      return;
    }
    setKind(provider.kind);
    setEnabled(provider.enabled);
    setDisplayName(provider.displayName);
    setDomainsText(provider.domains.join(', '));
    setClientSecret('');
    if (provider.kind === 'saml') {
      setIdpEntityId(provider.idpEntityId);
      setSsoUrl(provider.ssoUrl);
      setMetadataUrl(provider.metadataUrl ?? '');
      setCertificatePem(provider.certificatePem ?? '');
      setIssuer('');
      setDiscoveryUrl('');
      setClientId('');
    } else {
      setIssuer(provider.issuer);
      setDiscoveryUrl(provider.discoveryUrl ?? '');
      setClientId(provider.clientId);
      setIdpEntityId('');
      setSsoUrl('');
      setMetadataUrl('');
      setCertificatePem('');
    }
  }, []);

  /* The saved provider fills the form once. Shown again after being hidden the page reads the rest anew, and what is
     being typed stays. */
  const filled = useRef<string | null>(null);
  const load = useCallback(
    async (isRetry = false) => {
      if (isRetry) setRetrying(true);
      try {
        const next = await ssoRequest<SsoSnapshot>(ssoRoot, 'GET');
        setSnapshot(next);
        if (filled.current !== ssoRoot) hydrateForm(next.provider);
        filled.current = ssoRoot;
        setLoadError('');
        setForbidden(false);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403) {
          setForbidden(true);
          setLoadError('');
        } else {
          setLoadError(error instanceof Error ? error.message : say('couldNotLoad'));
        }
      } finally {
        if (isRetry) setRetrying(false);
      }
    },
    [hydrateForm, ssoRoot],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  const copyValue = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
    } catch {
      setCopiedKey(null);
      const refused = { ok: false, text: say('common.theBrowserRefusedClipboard') };
      if (key === 'scimToken') setScimStatus(refused);
      else setProviderStatus(refused);
    }
  };

  const saveProvider = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy('save');
    setProviderStatus(null);
    setTestResult(null);
    try {
      const domains = parseDomainsInput(domainsText);
      const payload: Record<string, unknown> =
        kind === 'saml'
          ? {
              kind: 'saml',
              displayName: displayName.trim(),
              enabled,
              domains,
              idpEntityId: idpEntityId.trim(),
              ssoUrl: ssoUrl.trim(),
              ...(metadataUrl.trim() ? { metadataUrl: metadataUrl.trim() } : {}),
              ...(certificatePem.trim() ? { certificatePem: certificatePem.trim() } : {}),
            }
          : {
              kind: 'oidc',
              displayName: displayName.trim(),
              enabled,
              domains,
              issuer: issuer.trim(),
              clientId: clientId.trim(),
              ...(discoveryUrl.trim() ? { discoveryUrl: discoveryUrl.trim() } : {}),
              ...(clientSecret.length > 0 ? { clientSecret } : {}),
            };
      const updated = await ssoRequest<SsoSnapshot>(ssoRoot, 'POST', payload);
      setSnapshot(updated);
      hydrateForm(updated.provider);
      setProviderStatus({ ok: true, text: say('saved') });
    } catch (error) {
      setProviderStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    if (busy) return;
    setBusy('test');
    setProviderStatus(null);
    setTestResult(null);
    try {
      const reply = await ssoRequest<SsoTestReply>(`${ssoRoot}/test`, 'POST', {});
      setTestResult(reply);
      setProviderStatus({ ok: reply.ok, text: reply.ok ? say('testPassed') : say('testFailed') });
    } catch (error) {
      setProviderStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  const removeProvider = async () => {
    if (busy) return;
    setBusy('remove');
    setProviderStatus(null);
    setTestResult(null);
    try {
      await ssoRequest(`${ssoRoot}`, 'DELETE');
      const next = await ssoRequest<SsoSnapshot>(ssoRoot, 'GET');
      setSnapshot(next);
      hydrateForm(next.provider);
      setProviderStatus({ ok: true, text: say('removedProvider') });
    } catch (error) {
      setProviderStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  const rotateScimToken = async () => {
    if (busy) return;
    setBusy('rotate');
    setScimStatus(null);
    try {
      const reply = await ssoRequest<RotateTokenReply>(`${scimRoot}/rotate-token`, 'POST', {});
      setRevealedToken(reply.token);
      setCopiedKey(null);
      setScimStatus({ ok: true, text: say('tokenRotated') });
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              scim: {
                ...prev.scim,
                enabled: true,
                endpointUrl: reply.endpointUrl,
                hasToken: true,
                tokenPrefix: reply.tokenPrefix,
                rotatedAt: reply.rotatedAt,
              },
            }
          : prev,
      );
    } catch (error) {
      setScimStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  const revokeScimToken = async () => {
    if (busy) return;
    setBusy('revoke');
    setScimStatus(null);
    try {
      await ssoRequest(`${scimRoot}/token`, 'DELETE');
      setRevealedToken(null);
      setScimStatus({ ok: true, text: say('tokenRevoked') });
      setSnapshot((prev) =>
        prev
          ? {
              ...prev,
              scim: {
                ...prev.scim,
                enabled: false,
                hasToken: false,
                tokenPrefix: null,
                rotatedAt: null,
              },
            }
          : prev,
      );
    } catch (error) {
      setScimStatus({ ok: false, text: error instanceof Error ? error.message : say('failed') });
    } finally {
      setBusy(null);
    }
  };

  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;
  if (loadError && snapshot === null) {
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
  if (snapshot === null) return <p className="integrations-form-status">{say('loading')}</p>;

  const hasSavedProvider = snapshot.provider !== null;
  const hasOidcSecret = snapshot.provider?.kind === 'oidc' && snapshot.provider.hasClientSecret;
  const protocolOptions = [
    { value: 'saml' as const, label: say('kindSaml') },
    { value: 'oidc' as const, label: say('kindOidc') },
  ];

  const spRows = [
    { key: 'acs', label: say('acsUrlLabel'), copyAria: say('copyAcsUrl'), value: snapshot.sp.acsUrl },
    { key: 'entity', label: say('entityIdLabel'), copyAria: say('copyEntityId'), value: snapshot.sp.entityId },
    { key: 'callback', label: say('callbackUrlLabel'), copyAria: say('copyCallbackUrl'), value: snapshot.sp.callbackUrl },
    { key: 'scim', label: say('scimEndpointLabel'), copyAria: say('copyScimEndpoint'), value: snapshot.scim.endpointUrl },
  ];

  return (
    <div className="integrations-form">
      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <div className="integrations-form-head-meta">
            <h3>{say('spHeading')}</h3>
            <p className="integrations-form-note">{say('spNote')}</p>
          </div>
          <Badge tone="neutral" pill>
            {say('readOnlyBadge')}
          </Badge>
        </div>
        <div className="integrations-form-code-grid">
          {spRows.map((row) => (
            <div key={row.key} className="integrations-form-code-item">
              <span className="integrations-form-code-label">{row.label}</span>
              <div className="integrations-form-code-field">
                <code className="integrations-form-code-value" title={row.value}>
                  {row.value}
                </code>
                <Button type="button" size="sm" ariaLabel={row.copyAria} onClick={() => void copyValue(row.key, row.value)}>
                  {copiedKey === row.key ? say('copied') : say('copy')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </div>

      <form className="integrations-form-card" onSubmit={(event) => void saveProvider(event)}>
        <div className="integrations-form-head">
          <h3>{say('providerHeading')}</h3>
          <Badge tone={hasSavedProvider ? (snapshot.provider!.enabled ? 'good' : 'warning') : 'neutral'} pill>
            {hasSavedProvider ? (snapshot.provider!.enabled ? say('statusEnabled') : say('statusDisabled')) : say('statusNotConfigured')}
          </Badge>
        </div>

        <Select
          label={say('protocolLabel')}
          options={protocolOptions}
          value={kind}
          disabled={busy !== null}
          onValueChange={(next) => {
            setKind(next);
            setProviderStatus(null);
            setTestResult(null);
          }}
        />

        <Switch
          label={say('enabledLabel')}
          description={say('enabledHint')}
          checked={enabled}
          disabled={busy !== null}
          onCheckedChange={(checked) => setEnabled(checked)}
        />

        <TextField
          label={say('displayNameLabel')}
          placeholder={say('displayNamePlaceholder')}
          value={displayName}
          required
          disabled={busy !== null}
          onValueChange={setDisplayName}
        />

        <TextField
          label={say('domainsLabel')}
          hint={say('domainsHint')}
          placeholder={say('domainsPlaceholder')}
          value={domainsText}
          required
          disabled={busy !== null}
          onValueChange={setDomainsText}
        />

        {kind === 'saml' ? (
          <>
            <TextField
              label={say('idpEntityIdLabel')}
              placeholder={say('idpEntityIdPlaceholder')}
              value={idpEntityId}
              required
              disabled={busy !== null}
              onValueChange={setIdpEntityId}
            />
            <TextField
              label={say('ssoUrlLabel')}
              placeholder={say('ssoUrlPlaceholder')}
              type="url"
              value={ssoUrl}
              required
              disabled={busy !== null}
              onValueChange={setSsoUrl}
            />
            <TextField
              label={say('metadataUrlLabel')}
              placeholder={say('metadataUrlPlaceholder')}
              type="url"
              value={metadataUrl}
              disabled={busy !== null}
              onValueChange={setMetadataUrl}
            />
            <TextArea
              label={say('certificateLabel')}
              hint={say('certificateHint')}
              placeholder={say('certificatePlaceholder')}
              value={certificatePem}
              rows={5}
              monospace
              disabled={busy !== null}
              onValueChange={setCertificatePem}
            />
          </>
        ) : (
          <>
            <TextField
              label={say('issuerLabel')}
              placeholder={say('issuerPlaceholder')}
              type="url"
              value={issuer}
              required
              disabled={busy !== null}
              onValueChange={setIssuer}
            />
            <TextField
              label={say('discoveryUrlLabel')}
              placeholder={say('discoveryUrlPlaceholder')}
              type="url"
              value={discoveryUrl}
              disabled={busy !== null}
              onValueChange={setDiscoveryUrl}
            />
            <TextField
              label={say('clientIdLabel')}
              placeholder={say('clientIdPlaceholder')}
              value={clientId}
              required
              disabled={busy !== null}
              onValueChange={setClientId}
            />
            <Field label={say('clientSecretLabel')} hint={hasOidcSecret ? say('clientSecretStoredHint') : say('clientSecretEmptyHint')}>
              <input
                data-slot="input"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={say('clientSecretPlaceholder')}
                value={clientSecret}
                disabled={busy !== null}
                onChange={(event) => setClientSecret(event.target.value)}
              />
            </Field>
          </>
        )}

        {providerStatus ? (
          <p
            className="integrations-form-status"
            data-ok={providerStatus.ok ? 'true' : 'false'}
            role={providerStatus.ok ? 'status' : 'alert'}
          >
            {providerStatus.text}
          </p>
        ) : null}

        {testResult ? (
          <div className="integrations-form-divider-list">
            {testResult.checks.map((check) => (
              <div key={check.id} className="integrations-form-divider-item">
                <div>
                  <strong>{check.label}</strong>
                  <p className="integrations-form-note">{check.detail}</p>
                </div>
                <Badge tone={check.ok ? 'good' : 'critical'} pill>
                  {check.ok ? say('checkPassed') : say('checkFailed')}
                </Badge>
              </div>
            ))}
          </div>
        ) : null}

        <div className="integrations-form-actions">
          {hasSavedProvider ? (
            <Button
              type="button"
              variant="danger-soft"
              disabled={busy !== null}
              loading={busy === 'remove'}
              loadingLabel={say('removing')}
              onClick={() => void removeProvider()}
            >
              {say('removeProvider')}
            </Button>
          ) : null}
          <div className="integrations-form-actions integrations-form-actions-end">
            <Button
              type="button"
              disabled={busy !== null || !hasSavedProvider}
              loading={busy === 'test'}
              loadingLabel={say('testing')}
              onClick={() => void runTest()}
            >
              {say('testConnection')}
            </Button>
            <Button type="submit" variant="primary" disabled={busy !== null} loading={busy === 'save'} loadingLabel={say('saving')}>
              {say('save')}
            </Button>
          </div>
        </div>
      </form>

      <div className="integrations-form-card">
        <div className="integrations-form-head">
          <h3>{say('scimHeading')}</h3>
          <Badge tone={snapshot.scim.hasToken ? 'good' : 'neutral'} pill>
            {snapshot.scim.hasToken ? say('scimActive') : say('scimInactive')}
          </Badge>
        </div>
        <p className="integrations-form-note">{say('scimNote')}</p>

        <div className="integrations-form-token-box">
          <span className="integrations-form-eyebrow">{say('scimBearerLabel')}</span>
          {snapshot.scim.hasToken && snapshot.scim.tokenPrefix ? (
            <>
              <p className="integrations-form-token-prefix">{say('scimTokenPrefix', { prefix: snapshot.scim.tokenPrefix })}</p>
              {snapshot.scim.rotatedAt ? (
                <p className="integrations-form-note">{say('scimRotatedAt', { time: formatWhen(snapshot.scim.rotatedAt) })}</p>
              ) : null}
            </>
          ) : (
            <p className="integrations-form-note">{say('scimNoToken')}</p>
          )}
        </div>

        {revealedToken ? (
          <div className="integrations-form-token-box" role="status">
            <p className="integrations-form-status" data-ok="true">
              {say('scimOneTimeNotice')}
            </p>
            <div className="integrations-form-code-field">
              <code className="integrations-form-code-value" title={revealedToken}>
                {revealedToken}
              </code>
              <Button type="button" size="sm" ariaLabel={say('copyScimToken')} onClick={() => void copyValue('scimToken', revealedToken)}>
                {copiedKey === 'scimToken' ? say('copied') : say('copy')}
              </Button>
            </div>
            <div className="integrations-form-actions">
              <Button type="button" size="sm" variant="ghost" onClick={() => setRevealedToken(null)}>
                {say('dismiss')}
              </Button>
            </div>
          </div>
        ) : null}

        {scimStatus ? (
          <p className="integrations-form-status" data-ok={scimStatus.ok ? 'true' : 'false'} role={scimStatus.ok ? 'status' : 'alert'}>
            {scimStatus.text}
          </p>
        ) : null}

        <div className="integrations-form-actions">
          <Button
            type="button"
            variant={snapshot.scim.hasToken ? 'secondary' : 'primary'}
            disabled={busy !== null}
            loading={busy === 'rotate'}
            loadingLabel={say('rotatingToken')}
            onClick={() => void rotateScimToken()}
          >
            {snapshot.scim.hasToken ? say('rotateToken') : say('generateToken')}
          </Button>
          {snapshot.scim.hasToken ? (
            <Button
              type="button"
              variant="danger-soft"
              disabled={busy !== null}
              loading={busy === 'revoke'}
              loadingLabel={say('revokingToken')}
              onClick={() => void revokeScimToken()}
            >
              {say('revokeToken')}
            </Button>
          ) : null}
        </div>

        <p className="integrations-form-note">{say('scimRotateHint')}</p>
      </div>
    </div>
  );
}
