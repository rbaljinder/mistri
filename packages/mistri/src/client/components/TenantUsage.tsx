/**
 * Self-serve tenant usage, quotas, and billing portal Settings room: lets
 * tenant administrators inspect their workspace's current subscription plan,
 * live API request and file storage quota utilization, custom usage meters,
 * and open a sanitized external billing portal over the auto-mounted
 * `GET /api/tenant/usage` endpoint.
 *
 * Reuses `IntegrationsForm.css`, `.meter-wrap` / `.pct-bar` semantic tokens,
 * and `@mistriwork/ui` primitives so zero new CSS bytes are added to the
 * client bundle.
 */
import { useCallback, useEffect, useState } from 'react';
import { formatBytes, formatDateTime, formatNumber, formatPercent } from '@mistriwork/kit/client/locale.js';
import { captureSessionIdentity, captureTenantLease } from '@mistriwork/kit/client/sessionIdentity.js';
import { fetchServer } from '@mistriwork/kit/client/transport.js';
import { Button, ButtonLink } from '@mistriwork/ui/Button.js';
import { Badge, type BadgeTone } from '@mistriwork/ui/HeroBlocks.js';
import { TENANT_HTTP_HEADERS } from '../../shared/tenantContext.js';
import './IntegrationsForm.css';
import { say } from '../copy/dashboards/components/TenantUsage.js';

type PlanStatus = 'active' | 'trialing' | 'past_due' | 'canceled';

interface UsagePlan {
  readonly id: string;
  readonly name: string;
  readonly status?: PlanStatus;
}

interface UsageRequestQuota {
  readonly used: number;
  readonly limit: number;
  readonly windowMs?: number;
  readonly resetAt?: string;
}

interface UsageUploadQuota {
  readonly usedBytes: number;
  readonly limitBytes: number;
  readonly count?: number;
}

interface UsageMeter {
  readonly id: string;
  readonly label: string;
  readonly used: number;
  readonly limit?: number;
  readonly unit?: string;
  readonly resetAt?: string;
}

interface UsageAiBudget {
  readonly spentUsdToday: number;
  readonly limitUsdPerDay: number;
  readonly percentUsed: number;
  readonly exceeded: boolean;
}

interface UsageSnapshot {
  readonly tenantId: string;
  readonly plan: UsagePlan;
  readonly quotas: {
    readonly requests?: UsageRequestQuota;
    readonly uploads?: UsageUploadQuota;
  };
  readonly aiBudget?: UsageAiBudget;
  readonly meters: readonly UsageMeter[];
  readonly billingPortalUrl: string | null;
  readonly observedAt: string;
}

function usageHeaders(): Record<string, string> {
  const identity = captureSessionIdentity();
  const lease = identity.mode === 'authenticated' && identity.tenantRequired ? captureTenantLease(identity) : undefined;
  return {
    ...(identity.mode === 'authenticated' && identity.accountId ? { [TENANT_HTTP_HEADERS.account]: identity.accountId } : {}),
    ...(lease?.tenantId ? { [TENANT_HTTP_HEADERS.tenant]: lease.tenantId } : {}),
  };
}

async function fetchUsageSnapshot(path: string): Promise<UsageSnapshot> {
  const res = await fetchServer(path, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: usageHeaders(),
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
  return parsed as unknown as UsageSnapshot;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function safeHttpsPortalUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlOrWhitespace(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function utilizationPercent(used: number, limit: number): number {
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

function meterToneClass(percent: number): string {
  if (percent >= 90) return 'meter-bad';
  if (percent >= 75) return 'meter-warn';
  return 'meter-good';
}

function planStatusTone(status: PlanStatus): BadgeTone {
  switch (status) {
    case 'active':
      return 'good';
    case 'trialing':
      return 'info';
    case 'past_due':
      return 'warning';
    case 'canceled':
      return 'critical';
  }
}

function planStatusLabel(status: PlanStatus): string {
  switch (status) {
    case 'active':
      return say('statusActive');
    case 'trialing':
      return say('statusTrialing');
    case 'past_due':
      return say('statusPastDue');
    case 'canceled':
      return say('statusCanceled');
  }
}

function when(value: string): string {
  const at = Date.parse(value);
  return Number.isFinite(at) ? formatDateTime(at) : value;
}

function formatMeterAmount(value: number, unit?: string): string {
  const formatted = formatNumber(value);
  return unit ? `${formatted} ${unit}` : formatted;
}

function QuotaProgress({ percent, label, showPercent = true }: { percent: number; label: string; showPercent?: boolean }) {
  return (
    <div
      className={`meter-wrap meter-fluid ${meterToneClass(percent)}`}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
    >
      <span className="pct-bar">
        <span className="pct-fill" style={{ width: `${percent}%` }} />
      </span>
      {showPercent ? <span className="integrations-form-cell-num">{formatPercent(percent, { maximumFractionDigits: 0 })}</span> : null}
    </div>
  );
}

/** Self-serve Settings UI displaying tenant plan, quotas, meters, and billing portal access. */
export function TenantUsage({ basePath = '/api/tenant/usage' }: { basePath?: string } = {}) {
  const endpoint = basePath.replace(/\/+$/, '') || '/api/tenant/usage';
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null);
  const [failed, setFailed] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      try {
        const next = await fetchUsageSnapshot(endpoint);
        setSnapshot(next);
        setFailed('');
        setForbidden(false);
      } catch (error) {
        const status = (error as { status?: number }).status;
        if (status === 403) {
          setForbidden(true);
          setFailed('');
        } else {
          setFailed(error instanceof Error ? error.message : say('couldNotLoad'));
        }
      } finally {
        if (isRefresh) setRefreshing(false);
      }
    },
    [endpoint],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  if (forbidden) return <p className="integrations-form-status">{say('adminOnly')}</p>;
  if (failed && snapshot === null) {
    return (
      <div className="integrations-form">
        <div className="integrations-form-card integrations-form-card-full">
          <p className="integrations-form-status" data-ok="false" role="alert">
            {failed}
          </p>
          <div className="form-actions">
            <Button type="button" loading={refreshing} loadingLabel={say('refreshing')} onClick={() => void load(true)}>
              {say('refresh')}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (snapshot === null) return <p className="integrations-form-status">{say('loading')}</p>;

  const portalUrl = safeHttpsPortalUrl(snapshot.billingPortalUrl);
  const requests = snapshot.quotas.requests;
  const uploads = snapshot.quotas.uploads;
  const aiBudget = snapshot.aiBudget;
  const requestsPercent = requests ? utilizationPercent(requests.used, requests.limit) : 0;
  const uploadsPercent = uploads ? utilizationPercent(uploads.usedBytes, uploads.limitBytes) : 0;
  const aiBudgetPercent = aiBudget ? Math.min(100, Math.max(0, Math.round(aiBudget.percentUsed))) : 0;
  const formatUsd = (amount: number) => say('usdAmount', { amount: amount > 0 && amount < 0.01 ? amount.toFixed(4) : amount.toFixed(2) });
  const hasQuotas = Boolean(requests || uploads || aiBudget);

  return (
    <div className="integrations-form">
      <div className="integrations-form-card integrations-form-card-full">
        <div className="integrations-form-head">
          <div className="integrations-form-head-meta">
            <span className="integrations-form-eyebrow">{say('planHeading')}</span>
            <div className="integrations-form-head-title">
              <strong className="integrations-form-plan-title">{snapshot.plan.name}</strong>
              {snapshot.plan.status ? (
                <Badge tone={planStatusTone(snapshot.plan.status)} pill>
                  {planStatusLabel(snapshot.plan.status)}
                </Badge>
              ) : null}
            </div>
            <p className="integrations-form-note">{say('observedAt', { time: when(snapshot.observedAt) })}</p>
          </div>
          <div className="integrations-form-actions">
            <Button type="button" loading={refreshing} loadingLabel={say('refreshing')} onClick={() => void load(true)}>
              {say('refresh')}
            </Button>
            {portalUrl ? (
              <ButtonLink href={portalUrl} target="_blank" rel="noopener noreferrer" variant="primary">
                {say('manageBilling')}
              </ButtonLink>
            ) : null}
          </div>
        </div>
        {failed ? (
          <p className="integrations-form-status" data-ok="false" role="alert">
            {failed}
          </p>
        ) : null}
      </div>

      {hasQuotas ? (
        <div className="integrations-form-quota-grid">
          {requests ? (
            <div className="integrations-form-quota-card">
              <div className="integrations-form-head">
                <h3>{say('requestsHeading')}</h3>
                <span className="integrations-form-metric-pct">{formatPercent(requestsPercent, { maximumFractionDigits: 0 })}</span>
              </div>
              <p className="integrations-form-metric-value">
                {say('usageOfLimit', { used: formatNumber(requests.used), limit: formatNumber(requests.limit) })}
              </p>
              <QuotaProgress percent={requestsPercent} label={say('requestsProgressLabel')} showPercent={false} />
              {requests.resetAt ? (
                <p className="integrations-form-quota-foot">{say('resetsAt', { time: when(requests.resetAt) })}</p>
              ) : null}
            </div>
          ) : null}

          {uploads ? (
            <div className="integrations-form-quota-card">
              <div className="integrations-form-head">
                <h3>{say('uploadsHeading')}</h3>
                <span className="integrations-form-metric-pct">{formatPercent(uploadsPercent, { maximumFractionDigits: 0 })}</span>
              </div>
              <p className="integrations-form-metric-value">
                {say('usageOfLimit', { used: formatBytes(uploads.usedBytes), limit: formatBytes(uploads.limitBytes) })}
              </p>
              <QuotaProgress percent={uploadsPercent} label={say('uploadsProgressLabel')} showPercent={false} />
              {uploads.count !== undefined ? (
                <p className="integrations-form-quota-foot">{say('uploadCount', { count: formatNumber(uploads.count) })}</p>
              ) : null}
            </div>
          ) : null}

          {aiBudget ? (
            <div className="integrations-form-quota-card">
              <div className="integrations-form-head">
                <h3>{say('aiBudgetHeading')}</h3>
                <div className="integrations-form-head-title">
                  {aiBudget.exceeded ? (
                    <Badge tone="critical" pill>
                      {say('aiBudgetExceeded')}
                    </Badge>
                  ) : aiBudgetPercent >= 80 ? (
                    <Badge tone="warning" pill>
                      {say('aiBudgetNearLimit')}
                    </Badge>
                  ) : null}
                  <span className="integrations-form-metric-pct">{formatPercent(aiBudgetPercent, { maximumFractionDigits: 0 })}</span>
                </div>
              </div>
              <p className="integrations-form-metric-value">
                {say('usageOfLimit', { used: formatUsd(aiBudget.spentUsdToday), limit: formatUsd(aiBudget.limitUsdPerDay) })}
              </p>
              <QuotaProgress percent={aiBudgetPercent} label={say('aiBudgetProgressLabel')} showPercent={false} />
              {!aiBudget.exceeded && aiBudgetPercent < 80 ? (
                <p className="integrations-form-quota-foot">{say('aiBudgetWithinCap')}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="integrations-form-card integrations-form-card-full">
        <h3>{say('metersHeading')}</h3>
        {snapshot.meters.length === 0 ? (
          <p className="integrations-form-note">{say('noMeters')}</p>
        ) : (
          <div className="integrations-form-table-wrap">
            <table className="integrations-form-table">
              <thead>
                <tr>
                  <th scope="col">{say('meterColumn')}</th>
                  <th scope="col">{say('utilizationColumn')}</th>
                  <th scope="col" className="integrations-form-cell-num">
                    {say('usedColumn')}
                  </th>
                  <th scope="col" className="integrations-form-cell-num">
                    {say('limitColumn')}
                  </th>
                  <th scope="col" className="integrations-form-cell-num">
                    {say('resetColumn')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {snapshot.meters.map((meter) => {
                  const meterPercent = meter.limit !== undefined && meter.limit > 0 ? utilizationPercent(meter.used, meter.limit) : null;
                  return (
                    <tr key={meter.id}>
                      <td>{meter.label}</td>
                      <td className="integrations-form-cell-meter">
                        {meterPercent !== null ? (
                          <QuotaProgress percent={meterPercent} label={meter.label} />
                        ) : (
                          <span>{say('noReset')}</span>
                        )}
                      </td>
                      <td className="integrations-form-cell-num">
                        <strong>{formatMeterAmount(meter.used, meter.unit)}</strong>
                      </td>
                      <td className="integrations-form-cell-num">
                        {meter.limit !== undefined ? formatMeterAmount(meter.limit, meter.unit) : say('unlimited')}
                      </td>
                      <td className="integrations-form-cell-num">{meter.resetAt ? when(meter.resetAt) : say('noReset')}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
