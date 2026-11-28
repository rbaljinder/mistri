/**
 * The tenant switch, the engine-neutral half: stored in the unified `app_setting`
 * table under `namespace = 'switch'`, keyed by `(app, tenant, '', feature)`.
 */
import { APP_SETTING_TABLE } from '@mistriwork/engine/adapters/appSetting.js';

export const TENANT_SWITCH_STORE_ID = 'tenant-switch';
export const TENANT_SWITCH_VERSION = 1;
export const TENANT_SWITCH_NAMESPACE = 'switch';
export const TENANT_SWITCH_TABLES = Object.freeze({
  setting: APP_SETTING_TABLE,
});

/** The assistant's one switch per tenant. */
export const ASSISTANT_FEATURE = 'assistant';
/** A decision provider's switch (a provider is a short lowercase name, decisionStore.ts). */
export const decideFeature = (provider: string): string => `decide:${provider}`;
/** What `LIKE` takes to find every decision provider's switch: `decide:` has no wildcard in it. */
export const DECIDE_FEATURES = 'decide:%';
/** The provider a decision feature names. */
export const providerOf = (feature: string): string => feature.slice('decide:'.length);
