/**
 * A tenant's branding, served: read from the deployment's branding store
 * (adapters/branding), kept in the shared cache so every instance answers from
 * the same copy, dropped from it on a save so every instance reads the new one
 * on its next page, and dressed as the presentation the shell, the sign-in page
 * and a public form already wear (http/recordBranding.ts, appTheme.js).
 *
 * A save is the one door in: the value is checked field by field and by the
 * theme validator (shared/tenantBranding.ts), the logo by its bytes
 * (brandingLogo.ts), and only then written. What a reader receives is compiled
 * again from the stored value on every cache miss; a stored value that no
 * longer parses (the App narrowed `allow`) is the App's own brand, never an
 * error page.
 */
import type { CacheStore } from '@mistriwork/engine/adapters/cache/cacheStore.js';
import { metrics } from '@mistriwork/engine/adapters/telemetry/metrics.js';
import {
  BrandingChanged,
  isBrandingRevision,
  type BrandingLogoQuery,
  type BrandingQuery,
  type BrandingWrite,
  type StoredBranding,
  type StoredBrandingLogo,
} from '../../adapters/branding/branding.js';
import type { AppDef } from '../../shared/app.js';
import { tenantBrandingPresentation } from '../../shared/branding.js';
import {
  audienceBranding,
  BrandingRefused,
  parseTenantBranding,
  tenantTheme,
  validateTenantBranding,
  type BrandingDeclaration,
  type TenantBrandingValue,
} from '../../shared/tenantBranding.js';
import type { BrandingPresentation } from '../http/recordBranding.js';
import type { MailBrand } from '../email/mailLinkPage.js';
import { imageAspect } from '../app/imageShape.js';
import { admitFavicon, admitLogo, imageHeaders, LogoRefused, type AdmittedLogo } from '../app/brandImage.js';

/** The deployment's store, as its facade lends it (tenantDeployment.ts). */
interface TenantBrandingStore {
  read(query: BrandingQuery): Promise<StoredBranding | null>;
  logo(query: BrandingLogoQuery): Promise<StoredBrandingLogo | null>;
  write(write: BrandingWrite): Promise<number>;
}

/** Where a logo is served: on the App's own origin, under its API, by content hash. */
export const BRANDING_LOGO_PATH = '/api/branding/logo/';
const brandingLogoAddress = (hash: string) => `${BRANDING_LOGO_PATH}${hash}`;

/**
 * How a logo is served: as the type its bytes were sniffed as, never guessed again by the browser, cached for
 * good (a new logo is a new address), and, opened on its own, a sandboxed document that runs nothing.
 */
export function brandingLogoHeaders(logo: StoredBrandingLogo): Record<string, string> {
  return imageHeaders(logo.type, logo.bytes.byteLength);
}

/* Five minutes: a save drops the copy at once; this only bounds a copy whose drop was lost. */
const TTL_MS = 5 * 60_000;
/* A raster logo at its bound, as base64 — what the save's body may carry beside the value. */
const LOGO_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

interface TenantBrandingState {
  readonly value: TenantBrandingValue;
  readonly revision: number;
}

export interface TenantBrandingService {
  readonly declaration: BrandingDeclaration;
  /** The tenant's look and name for the page, or undefined for the App's own. Never throws. */
  /** `public`: a signed-out visitor's page; `roles`: the account's, for the theme `ui.theme.for` dresses it in. */
  presentation(
    tenant: string,
    options?: { readonly private?: boolean; readonly public?: boolean; readonly roles?: readonly string[] },
  ): Promise<BrandingPresentation | undefined>;
  /** The saved value and its revision (0: never saved), for the Branding block. */
  state(tenant: string): Promise<TenantBrandingState>;
  /**
   * Check everything, then write. Throws BrandingRefused or LogoRefused with the sentence to show, and BrandingChanged
   * where somebody saved after `revision`, the one the value was made from. A save that names none replaces what is there.
   */
  save(
    tenant: string,
    input: { value: unknown; revision?: unknown; logo?: unknown; darkLogo?: unknown; favicon?: unknown },
    by: string,
  ): Promise<TenantBrandingState>;
  logo(hash: string): Promise<StoredBrandingLogo | null>;
  /** The tenant's name, logo and accent as mail wears them (the App's own where it saved none). Never throws. */
  mail(tenant: string): Promise<MailBrand>;
}

export function createTenantBrandingService(options: {
  readonly app: AppDef;
  readonly store: TenantBrandingStore;
  readonly cache: CacheStore;
  readonly now?: () => number;
}): TenantBrandingService {
  const { app, store, cache } = options;
  const declaration = app.branding;
  if (!declaration) throw new Error('Branding is served only for an App that declares it.');
  const now = options.now ?? Date.now;
  const key = (tenant: string) => `mistri:branding:${app.id}:${tenant}`;
  const evictChannel = `mistri:branding:evict:${app.id}`;
  const useRemoteL1 = cache.kind !== 'memory' && typeof cache.publish === 'function' && typeof cache.subscribe === 'function';
  const L1_TTL_MS = 30_000;
  const L1_MAX = 512;

  const inFlight = new Map<string, Promise<TenantBrandingState>>();
  const presentations = new Map<string, BrandingPresentation | undefined>();
  const localStates = new Map<string, { readonly state: TenantBrandingState; readonly until: number }>();
  const parsedByTenant = new Map<string, { readonly raw: string; readonly state: TenantBrandingState }>();
  const PRESENTATION_MAX = 256;

  /* A read under way goes with the copies: what it answers is from before, and is kept by nobody (`load`). */
  const dropLocal = (tenant: string) => {
    inFlight.delete(tenant);
    if (localStates.delete(tenant)) metrics.cacheOps.record(1, { layer: 'branding_l1', result: 'evict' });
    parsedByTenant.delete(tenant);
    for (const memoKey of presentations.keys()) if (memoKey.startsWith(`${tenant}\0`)) presentations.delete(memoKey);
  };
  const clearLocal = () => {
    inFlight.clear();
    if (localStates.size > 0) metrics.cacheOps.record(localStates.size, { layer: 'branding_l1', result: 'evict' });
    localStates.clear();
    parsedByTenant.clear();
    presentations.clear();
  };
  if (useRemoteL1) {
    cache.subscribe!(
      evictChannel,
      (tenant) => {
        if (tenant) dropLocal(tenant);
      },
      { onReconnect: clearLocal },
    );
  }
  const keepLocal = (tenant: string, state: TenantBrandingState) => {
    if (!useRemoteL1) return;
    localStates.delete(tenant);
    if (localStates.size >= L1_MAX) localStates.delete(localStates.keys().next().value!);
    localStates.set(tenant, { state, until: now() + L1_TTL_MS });
  };
  const parseStored = (tenant: string, raw: string): TenantBrandingState | null => {
    const memo = parsedByTenant.get(tenant);
    if (memo && memo.raw === raw) return memo.state;
    let stored: { value: string; revision: number } | null = null;
    try {
      stored = JSON.parse(raw) as { value: string; revision: number } | null;
    } catch {
      return null;
    }
    if (!stored || typeof stored.value !== 'string' || typeof stored.revision !== 'number') return null;
    let state: TenantBrandingState;
    try {
      state = { value: parseTenantBranding(JSON.parse(stored.value), declaration), revision: stored.revision };
    } catch {
      state = { value: {}, revision: stored.revision };
    }
    if (parsedByTenant.size >= L1_MAX) parsedByTenant.delete(parsedByTenant.keys().next().value!);
    parsedByTenant.set(tenant, { raw, state });
    return state;
  };

  /** What the store holds now, past every copy of it. */
  const stored = async (tenant: string): Promise<{ readonly raw: string; readonly state: TenantBrandingState }> => {
    const row = await store.read({ app: app.id, tenant });
    const raw = JSON.stringify(row ? { value: row.value, revision: row.revision } : { value: '{}', revision: 0 });
    return { raw, state: parseStored(tenant, raw) ?? { value: {}, revision: row?.revision ?? 0 } };
  };
  /** Every instance reads the store on its next page: the copies are gone. */
  const evict = async (tenant: string) => {
    dropLocal(tenant);
    await cache.delete(key(tenant)).catch(() => {});
    if (useRemoteL1) void cache.publish!(evictChannel, tenant).catch(() => {});
  };

  /** The stored value, parsed against today's declaration; a value it no longer admits is none. */
  const load = (tenant: string): Promise<TenantBrandingState> => {
    if (useRemoteL1) {
      const hit = localStates.get(tenant);
      if (hit && hit.until > now()) {
        metrics.cacheOps.record(1, { layer: 'branding_l1', result: 'hit' });
        return Promise.resolve(hit.state);
      }
      if (hit) localStates.delete(tenant);
      metrics.cacheOps.record(1, { layer: 'branding_l1', result: 'miss' });
    }
    const running = inFlight.get(tenant);
    if (running) return running;
    const read = async (): Promise<TenantBrandingState> => {
      try {
        const cached = await cache.get(key(tenant));
        if (cached !== undefined) {
          const parsed = parseStored(tenant, cached);
          if (parsed !== null) {
            metrics.cacheOps.record(1, { layer: 'branding_l2', result: 'hit' });
            keepLocal(tenant, parsed);
            return parsed;
          }
        }
        metrics.cacheOps.record(1, { layer: 'branding_l2', result: 'miss' });
      } catch {
        metrics.cacheOps.record(1, { layer: 'branding_l2', result: 'miss' });
        /* cache read failure degrades to store lookup */
      }
      const { raw, state } = await stored(tenant);
      // Read before a save that has landed since: right for whoever asked then, and never the copy the next ones share.
      if (inFlight.get(tenant) !== work) return state;
      void cache.set(key(tenant), raw, TTL_MS).catch(() => {});
      keepLocal(tenant, state);
      return state;
    };
    const work: Promise<TenantBrandingState> = read().finally(() => {
      if (inFlight.get(tenant) === work) inFlight.delete(tenant);
    });
    inFlight.set(tenant, work);
    return work;
  };

  return Object.freeze({
    declaration,
    /** `public`: a signed-out visitor's page; `roles`: the account's, for the theme `ui.theme.for` dresses it in. */
    async presentation(tenant: string, presentationOptions: { private?: boolean; public?: boolean; roles?: readonly string[] } = {}) {
      try {
        const { value: saved, revision } = await load(tenant);
        if (!revision || !Object.keys(saved).length) return undefined;
        const privately = presentationOptions.private !== false;
        const publicly = presentationOptions.public === true;
        const rolesKey = presentationOptions.roles?.length ? [...presentationOptions.roles].sort().join('\0') : '';
        const memoKey = `${tenant}\0${revision}\0${privately ? 1 : 0}\0${publicly ? 1 : 0}\0${rolesKey}`;
        if (presentations.has(memoKey)) return presentations.get(memoKey);
        const worn = audienceBranding(declaration, saved, { public: presentationOptions.public, roles: presentationOptions.roles });
        const value = worn.value;
        const theme = tenantTheme(worn.declaration, value);
        const built = Object.freeze({
          value: tenantBrandingPresentation({
            selection: {
              deployment: app.id,
              app: app.id,
              source: 'tenant-branding',
              bindingRevision: String(revision),
              catalogRevision: 'tenant-branding',
              tenant,
            },
            revision: String(revision),
            theme,
            ...(value.name ? { name: value.name } : {}),
            ...(value.logo
              ? { mark: brandingLogoAddress(value.logo.hash), ...(value.logo.aspect ? { markAspect: value.logo.aspect } : {}) }
              : {}),
            ...(value.logo && value.logoDark ? { darkMark: brandingLogoAddress(value.logoDark.hash) } : {}),
            ...(value.favicon ? { icon: brandingLogoAddress(value.favicon.hash) } : {}),
          }),
          private: privately,
          readerPicker: privately,
        });
        if (presentations.size >= PRESENTATION_MAX) presentations.delete(presentations.keys().next().value!);
        presentations.set(memoKey, built);
        return built;
      } catch {
        return undefined;
      }
    },
    state: load,
    async save(
      tenant: string,
      input: { value: unknown; revision?: unknown; logo?: unknown; darkLogo?: unknown; favicon?: unknown },
      by: string,
    ) {
      /* The dark logo is admitted as the light one is; `null` removes it, absent keeps the stored one. */
      const admit = (upload: unknown, admitting: (bytes: Buffer) => AdmittedLogo = admitLogo): AdmittedLogo | undefined => {
        if (typeof upload === 'string') {
          if (upload.length > 360_000 || !LOGO_BASE64.test(upload))
            throw new LogoRefused('This logo could not be read. Choose the file again.');
          return admitting(Buffer.from(upload, 'base64'));
        }
        if (upload !== undefined && upload !== null) throw new LogoRefused('This logo could not be read. Choose the file again.');
        return undefined;
      };
      const admitted = admit(input.logo);
      const admittedDark = admit(input.darkLogo);
      const admittedIcon = admit(input.favicon, admitFavicon);
      if (input.revision !== undefined && !isBrandingRevision(input.revision))
        throw new BrandingRefused([{ field: 'name', message: 'This branding could not be read.' }]);
      /* From the store, not a copy: the pictures this save does not name are kept from it, and the write expects its
         revision, so a save landing between here and there is never undone. */
      const { state: current } = await stored(tenant);
      if (input.revision !== undefined && input.revision !== current.revision) {
        // The copy it was read from may be the old one: the next read must not hand it out again.
        await evict(tenant);
        throw new BrandingChanged();
      }
      const raw =
        input.value && typeof input.value === 'object' && !Array.isArray(input.value) ? { ...(input.value as object) } : input.value;
      if (raw && typeof raw === 'object') {
        const fields = raw as Record<string, unknown>;
        // The logo is the upload's or the stored one, never a hash the body names.
        delete fields.logo;
        delete fields.logoDark;
        delete fields.favicon;
        if (admitted) {
          const aspect = imageAspect(admitted.bytes);
          fields.logo = { hash: admitted.hash, type: admitted.type, ...(aspect ? { aspect } : {}) };
        } else if (input.logo !== null && current.value.logo) fields.logo = current.value.logo;
        // A dark logo belongs to a logo: with none, there is nothing for it to stand in for.
        if (fields.logo) {
          if (admittedDark) fields.logoDark = { hash: admittedDark.hash, type: admittedDark.type };
          else if (input.darkLogo !== null && current.value.logoDark) fields.logoDark = current.value.logoDark;
        }
        // The tab icon stands alone: a tenant may set one without a logo. `null` removes it, absent keeps the stored one.
        if (admittedIcon) fields.favicon = { hash: admittedIcon.hash, type: admittedIcon.type };
        else if (input.favicon !== null && current.value.favicon) fields.favicon = current.value.favicon;
      }
      let value: TenantBrandingValue;
      try {
        value = validateTenantBranding(raw, declaration);
      } catch (error) {
        if (error instanceof BrandingRefused) throw error;
        throw new BrandingRefused([{ field: 'name', message: 'This branding could not be read.' }]);
      }
      const write: BrandingWrite = {
        app: app.id,
        tenant,
        expected: current.revision,
        value: JSON.stringify(value),
        logoHash: value.logo?.hash ?? null,
        ...(admitted ? { logo: { hash: admitted.hash, type: admitted.type, bytes: admitted.bytes } } : {}),
        ...(admittedDark && value.logoDark
          ? { darkLogo: { hash: admittedDark.hash, type: admittedDark.type, bytes: admittedDark.bytes } }
          : {}),
        ...(admittedIcon && value.favicon
          ? { favicon: { hash: admittedIcon.hash, type: admittedIcon.type, bytes: admittedIcon.bytes } }
          : {}),
        by,
        at: new Date(now()).toISOString(),
      };
      let revision: number;
      try {
        revision = await store.write(write);
      } catch (error) {
        if (error instanceof BrandingChanged) await evict(tenant);
        throw error;
      }
      await evict(tenant);
      return { value, revision };
    },
    logo: (hash: string) => store.logo({ app: app.id, hash }),
    async mail(tenant: string) {
      let value: TenantBrandingValue = {};
      try {
        value = (await load(tenant)).value;
      } catch {
        value = {};
      }
      const theme = tenantTheme(declaration, value);
      /* The words on a button are the ground they would sit on, as the shell's primary button draws them. */
      return Object.freeze({
        name: value.name ?? app.name,
        ...(value.logo ? { logo: brandingLogoAddress(value.logo.hash) } : {}),
        light: { accent: theme.light.accent, onAccent: theme.light.surface },
        dark: { accent: theme.dark.accent, onAccent: theme.dark.surface },
      });
    },
  });
}
