/**
 * A tenant's own Branding form: what the App's `branding.allow` lets its admins
 * change, beside a live workspace mini-preview of what their people will see —
 * the desktop shell, record list, figure, sign-in card and email header. The
 * preview and the refusals are the save's own (shared/tenantBranding.ts): what
 * this form says before Save is what the server would say after it. Members who
 * are not the App's `branding.editors` see the same form, read-only.
 *
 * Every color reaches the page through a custom property set from a value
 * that already matched `#rrggbb`; a logo is drawn from its own object URL
 * while unsaved, and from the App's logo address once saved.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent, type Dispatch, type SetStateAction } from 'react';
import type { ThemeDefinition, ThemeDensity } from '@mistriwork/engine/schema/theme.js';
import {
  accentFor,
  brandingFonts,
  brandingProblems,
  tenantTheme,
  type BrandingKey,
  type BrandingRefusal,
  type TenantBrandingValue,
} from '../../shared/tenantBranding.js';
import { api } from '@mistriwork/kit/client/core.js';
import { served } from '@mistriwork/kit/client/addressMount.js';
import { activeApp } from '../appState.js';
import { Button } from '@mistriwork/ui/Button.js';
import { Dropdown } from '@mistriwork/kit/client/components/Dropdown.js';
import { Field } from '@mistriwork/ui/Field.js';
import './BrandingForm.css';
import { say } from '../copy/dashboards/components/BrandingForm.js';
import { shellRoot } from '@mistriwork/kit/client/shellHost.js';

interface BrandingReply {
  branding: TenantBrandingValue;
  revision: number;
  editor: boolean;
  allow: BrandingKey[];
  themes: ThemeDefinition[];
  error?: string;
  errors?: BrandingRefusal[];
}

const HEX = /^#[0-9a-f]{6}$/;
const RADII = ['0px', '2px', '4px', '6px', '8px'];
const LOGO_ADDRESS = /^\/api\/branding\/logo\/[0-9a-f]{64}$/;
const ACCENT_PRESETS = ['#c2410c', '#15803d', '#1d4ed8', '#b45309', '#6d28d9', '#1c1917'] as const;

/** The draft as the save takes it: a key the form leaves empty is the App's. */
type Draft = { -readonly [K in keyof TenantBrandingValue]?: TenantBrandingValue[K] };
type PreviewMode = 'desktop' | 'signin';

function dark(): boolean {
  const root = shellRoot().dataset.theme;
  return root === 'dark' || (!root && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true);
}

function monogramFor(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return 'M';
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return `${words[0]![0] ?? ''}${words[1]![0] ?? ''}`.toUpperCase();
  return trimmed.slice(0, 1).toUpperCase();
}

function slugFor(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'workspace';
}

/** An upload not yet saved: its bytes for the save, its object URL for the preview, the file that URL is made of. */
type Upload = { base64: string; url: string; file: File };

/** Lets a preview's object URL go with the preview. A page only hidden comes back with its state, so the URL let go as
    it was hidden is made again as it is shown. */
function usePreviewUrl(upload: Upload | null | undefined, set: Dispatch<SetStateAction<Upload | null | undefined>>): void {
  const gone = useRef<string | null>(null);
  useEffect(() => {
    if (!upload) return;
    if (gone.current === upload.url) {
      set({ ...upload, url: URL.createObjectURL(upload.file) });
      return;
    }
    return () => {
      gone.current = upload.url;
      URL.revokeObjectURL(upload.url);
    };
  }, [upload, set]);
}

/**
 * What this person changed since `base`, laid over what somebody else saved meanwhile. A palette is its theme's, so the
 * two go together: one of theirs beside one of this person's could name a palette the theme does not have.
 */
function overLatest(base: TenantBrandingValue, draft: Draft, latest: TenantBrandingValue): Draft {
  const changed = new Set((Object.keys({ ...base, ...draft }) as (keyof Draft)[]).filter((key) => !same(base[key], draft[key])));
  if (changed.has('preset') || changed.has('palette')) changed.add('preset').add('palette');
  return { ...latest, ...Object.fromEntries([...changed].map((key) => [key, draft[key]])) };
}
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

export function BrandingForm() {
  const [reply, setReply] = useState<BrandingReply | null>(null);
  const [failed, setFailed] = useState('');
  const [draft, setDraft] = useState<Draft>({});
  /* An upload not yet saved; null removes the saved logo. */
  const [upload, setUpload] = useState<Upload | null | undefined>(undefined);
  /* The same for the dark logo, which belongs to a logo: removing the logo takes it too. */
  const [darkUpload, setDarkUpload] = useState<Upload | null | undefined>(undefined);
  /* The tab icon, the same way; unlike the dark logo it stands without a logo. */
  const [iconUpload, setIconUpload] = useState<Upload | null | undefined>(undefined);
  const [phase, setPhase] = useState<'idle' | 'saving'>('idle');
  const [message, setMessage] = useState('');
  const [refused, setRefused] = useState<BrandingRefusal[]>([]);
  const [previewMode, setPreviewMode] = useState<PreviewMode>('desktop');
  const file = useRef<HTMLInputElement>(null);
  const darkFile = useRef<HTMLInputElement>(null);
  const iconFile = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Shown again after being hidden, the form keeps its draft: the saved branding fills it once.
    if (reply) return;
    let alive = true;
    void (async () => {
      try {
        const got = (await api('/api/branding', {})) as BrandingReply;
        if (!alive) return;
        if (got.error) setFailed(got.error);
        else {
          setReply(got);
          setDraft({ ...got.branding });
        }
      } catch (error) {
        if (alive) setFailed(error instanceof Error ? error.message : say('couldNotLoad'));
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  usePreviewUrl(upload, setUpload);
  usePreviewUrl(darkUpload, setDarkUpload);
  usePreviewUrl(iconUpload, setIconUpload);
  /* Another picture may be chosen while one is read: the last choice for each is the one kept. */
  const picks = useRef(new Map<unknown, number>());

  const declaration = useMemo(() => (reply ? { themes: reply.themes, allow: reply.allow, editors: [] } : undefined), [reply]);
  /* What the save would judge: the draft without the color a reader is still typing. */
  const candidate = useMemo<TenantBrandingValue>(() => {
    const { accent, ...rest } = draft;
    return accent && HEX.test(accent.light) && HEX.test(accent.dark) ? { ...rest, accent } : rest;
  }, [draft]);
  const theme = useMemo(() => (declaration ? tenantTheme(declaration, candidate) : undefined), [declaration, candidate]);
  const problems = useMemo(() => (declaration ? brandingProblems(declaration, candidate) : []), [declaration, candidate]);

  if (failed)
    return (
      <p className="branding-form-note" role="alert">
        {failed}
      </p>
    );
  if (!reply || !declaration || !theme)
    return (
      <p className="branding-form-note" role="status">
        {say('loading')}
      </p>
    );

  const allowed = (key: BrandingKey) => reply.allow.includes(key);
  const editor = reply.editor;
  const app = activeApp();
  const name = draft.name?.trim() || app?.name || '';
  const monogram = monogramFor(name);
  const savedLogo = reply.branding.logo ? `/api/branding/logo/${reply.branding.logo.hash}` : undefined;
  const logo = upload === null ? undefined : (upload?.url ?? (savedLogo && LOGO_ADDRESS.test(savedLogo) ? served(savedLogo) : undefined));
  const savedDark = reply.branding.logoDark ? `/api/branding/logo/${reply.branding.logoDark.hash}` : undefined;
  const darkLogo =
    !logo || darkUpload === null
      ? undefined
      : (darkUpload?.url ?? (savedDark && LOGO_ADDRESS.test(savedDark) ? served(savedDark) : undefined));
  const savedIcon = reply.branding.favicon ? `/api/branding/logo/${reply.branding.favicon.hash}` : undefined;
  const tabIcon =
    iconUpload === null ? undefined : (iconUpload?.url ?? (savedIcon && LOGO_ADDRESS.test(savedIcon) ? served(savedIcon) : undefined));
  const chosen = reply.themes.find((item) => item.id === draft.preset) ?? reply.themes[0]!;
  const isDark = dark();
  const palette = theme[isDark ? 'dark' : 'light'];
  const problemFor = (field: BrandingKey) =>
    [...refused.filter((item) => item.field === field), ...(field === 'accent' ? problems : [])].map((item) => item.message)[0] ?? '';
  const set = (patch: Draft) => {
    setDraft((current) => ({ ...current, ...patch }));
    setMessage('');
    setRefused([]);
  };
  const accentText = draft.accent?.light ?? '';
  /* One accent for both grounds, the dark one derived as the save derives it, in the theme the draft wears. */
  const pairFor = (light: string) => accentFor(declaration!, candidate, light);
  const preview = {
    '--bp-ground': palette.ground,
    '--bp-surface': palette.surface,
    '--bp-ink': palette.ink,
    '--bp-muted': palette.inkMuted,
    '--bp-line': palette.line,
    '--bp-accent': palette.accent,
    '--bp-accent-soft': palette.accentSoft,
    '--bp-nav': palette.navGround ?? palette.surface,
    '--bp-nav-ink': palette.navInk ?? palette.ink,
    '--bp-nav-accent': palette.navAccent ?? palette.accent,
    '--bp-chart': palette.chart1 ?? palette.accent,
    '--bp-radius': draft.radius ?? theme.radius?.control ?? '4px',
    ...(draft.font ? { '--bp-font': draft.font } : {}),
  } as CSSProperties;
  const activeHex = HEX.test(accentText) ? accentText : palette.accent.toLowerCase();

  const pick = async (event: ChangeEvent<HTMLInputElement>, into: typeof setUpload) => {
    const chosenFile = event.target.files?.[0];
    event.target.value = '';
    if (!chosenFile) return;
    const mine = (picks.current.get(into) ?? 0) + 1;
    picks.current.set(into, mine);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await chosenFile.arrayBuffer());
    } catch (error) {
      if (mine === picks.current.get(into)) setMessage(error instanceof Error ? error.message : say('couldNotLoad'));
      return;
    }
    if (mine !== picks.current.get(into)) return;
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    into({ base64: btoa(binary), url: URL.createObjectURL(chosenFile), file: chosenFile });
    setMessage('');
    setRefused([]);
  };
  /* Somebody else saved first: theirs is read, this person's changes stay over it, and the next save is made from it. */
  const takeLatest = async (): Promise<boolean> => {
    try {
      const got = (await api('/api/branding', {})) as BrandingReply;
      if (got.error) return false;
      setReply(got);
      setDraft((current) => overLatest(reply.branding, current, got.branding));
      setRefused([]);
      return true;
    } catch {
      return false;
    }
  };
  const save = async () => {
    if (phase === 'saving' || !editor || problems.length) return;
    setPhase('saving');
    setMessage('');
    try {
      const { logo: _logo, logoDark: _logoDark, favicon: _favicon, ...value } = draft;
      const got = (await api('/api/branding/save', {
        branding:
          value.accent && !(HEX.test(value.accent.light) && HEX.test(value.accent.dark)) ? { ...value, accent: value.accent.light } : value,
        revision: reply.revision,
        ...(upload === undefined ? {} : { logo: upload === null ? null : upload.base64 }),
        ...(darkUpload === undefined ? {} : { darkLogo: darkUpload === null ? null : darkUpload.base64 }),
        ...(iconUpload === undefined ? {} : { favicon: iconUpload === null ? null : iconUpload.base64 }),
      })) as BrandingReply;
      if (got.error) {
        setRefused(got.errors ?? [{ field: 'name', message: got.error }]);
        setMessage(got.error);
      } else {
        setReply(got);
        setDraft({ ...got.branding });
        setUpload(undefined);
        setDarkUpload(undefined);
        setIconUpload(undefined);
        setMessage(say('saved'));
      }
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'branding_changed' && (await takeLatest())) setMessage(say('changedMeanwhile'));
      else setMessage(error instanceof Error ? error.message : say('couldNotSave'));
    } finally {
      setPhase('idle');
    }
  };
  const disabled = !editor || phase === 'saving';
  const showDensityOrCornerPair = allowed('radius') || allowed('density');
  const recordTitle = app?.name || say('sampleRecord');

  return (
    <div className="branding-form">
      <form
        className="branding-form-fields"
        style={preview}
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
        noValidate
      >
        <div className="branding-card-head">
          <div className="branding-card-head-meta">
            <h3>{say('identityTitle')}</h3>
            <p className="branding-form-note">{say('identityNote')}</p>
          </div>
        </div>
        {!editor && <p className="branding-form-note">{say('readOnly')}</p>}
        {allowed('name') && (
          <Field label={say('name')} hint={say('nameHint')} problem={problemFor('name')} size="sm">
            <input
              data-slot="input"
              name="name"
              value={draft.name ?? ''}
              placeholder={app?.name}
              maxLength={80}
              disabled={disabled}
              onChange={(event) => set({ name: event.target.value || undefined })}
            />
          </Field>
        )}
        {allowed('logo') && (
          <Field label={say('logo')} hint={say('logoHint')} problem={problemFor('logo')} size="sm" group>
            {(control) => (
              <div className="branding-form-logo" {...control} role="group">
                <div className="branding-form-logo-preview">
                  {!logo && (
                    <span className="branding-form-monogram" aria-hidden="true">
                      {monogram}
                    </span>
                  )}
                  <span className="branding-form-logo-box">{logo ? <img src={logo} alt="" width={96} height={24} /> : say('noLogo')}</span>
                </div>
                <div className="branding-form-logo-actions">
                  <input
                    ref={file}
                    type="file"
                    hidden
                    accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                    onChange={(event) => void pick(event, setUpload)}
                  />
                  <Button variant="secondary" size="sm" disabled={disabled} onClick={() => file.current?.click()}>
                    {say('chooseLogo')}
                  </Button>
                  {logo && (
                    <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setUpload(reply.branding.logo ? null : undefined)}>
                      {say('removeLogo')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Field>
        )}
        {allowed('logo') && logo && (
          <Field label={say('darkLogo')} hint={say('darkLogoHint')} size="sm" group>
            {(control) => (
              <div className="branding-form-logo" {...control} role="group">
                <div className="branding-form-logo-preview">
                  <span className="branding-form-logo-box branding-form-logo-box--dark">
                    {darkLogo ? <img src={darkLogo} alt="" width={96} height={24} /> : say('noDarkLogo')}
                  </span>
                </div>
                <div className="branding-form-logo-actions">
                  <input
                    ref={darkFile}
                    type="file"
                    hidden
                    accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                    onChange={(event) => void pick(event, setDarkUpload)}
                  />
                  <Button variant="secondary" size="sm" disabled={disabled} onClick={() => darkFile.current?.click()}>
                    {say('chooseLogo')}
                  </Button>
                  {darkLogo && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onClick={() => setDarkUpload(reply.branding.logoDark ? null : undefined)}
                    >
                      {say('removeLogo')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Field>
        )}
        {allowed('logo') && (
          <Field label={say('favicon')} hint={say('faviconHint')} problem={problemFor('logo')} size="sm" group>
            {(control) => (
              <div className="branding-form-logo" {...control} role="group">
                <div className="branding-form-logo-preview">
                  <span className="branding-form-logo-box">
                    {tabIcon ? <img src={tabIcon} alt="" width={32} height={32} /> : say('noFavicon')}
                  </span>
                </div>
                <div className="branding-form-logo-actions">
                  <input
                    ref={iconFile}
                    type="file"
                    hidden
                    accept="image/png,image/svg+xml,image/x-icon,.ico"
                    onChange={(event) => void pick(event, setIconUpload)}
                  />
                  <Button variant="secondary" size="sm" disabled={disabled} onClick={() => iconFile.current?.click()}>
                    {say('chooseLogo')}
                  </Button>
                  {tabIcon && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onClick={() => setIconUpload(reply.branding.favicon ? null : undefined)}
                    >
                      {say('removeLogo')}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </Field>
        )}
        {allowed('accent') && (
          <Field label={say('accent')} hint={say('accentHint')} problem={problemFor('accent')} size="sm" group>
            {(control) => (
              <div className="branding-form-accent-row" {...control} role="group">
                <div className="branding-form-swatches" role="group" aria-label={say('accentSwatches')}>
                  {ACCENT_PRESETS.map((hex) => {
                    const selected = activeHex === hex;
                    return (
                      <button
                        key={hex}
                        type="button"
                        className="branding-form-swatch"
                        style={{ '--swatch': hex } as CSSProperties}
                        aria-label={say('accentSwatchLabel', { hex })}
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => set({ accent: pairFor(hex) })}
                      >
                        {selected ? (
                          <svg
                            width={14}
                            height={14}
                            viewBox="0 0 16 16"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <path d="M3.5 8.5l3 3 6-6.5" />
                          </svg>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
                <div className="branding-form-accent">
                  <input
                    type="color"
                    aria-label={say('accentColor')}
                    value={HEX.test(accentText) ? accentText : palette.accent}
                    disabled={disabled}
                    onChange={(event) => set({ accent: pairFor(event.target.value) })}
                  />
                  <input
                    data-slot="input"
                    aria-label={say('accentColor')}
                    value={accentText}
                    placeholder={chosen.light.accent}
                    spellCheck={false}
                    maxLength={7}
                    disabled={disabled}
                    onChange={(event) => {
                      const typed = event.target.value.trim().toLowerCase();
                      set({ accent: typed ? (HEX.test(typed) ? pairFor(typed) : { light: typed, dark: typed }) : undefined });
                    }}
                  />
                </div>
              </div>
            )}
          </Field>
        )}
        {allowed('preset') && (
          <Field label={say('theme')} problem={problemFor('preset')} size="sm" group>
            {(control) =>
              reply.themes.length > 1 ? (
                <div className="branding-theme-grid" {...control} role="group" aria-label={say('theme')}>
                  {reply.themes.map((item) => {
                    const selected = (draft.preset ?? reply.themes[0]!.id) === item.id;
                    const modePalette = item[isDark ? 'dark' : 'light'];
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="branding-theme-tile"
                        aria-pressed={selected}
                        disabled={disabled}
                        onClick={() => set({ preset: item.id, palette: undefined })}
                      >
                        <span
                          className="branding-theme-swatch"
                          aria-hidden="true"
                          style={
                            {
                              '--tile-nav': modePalette.navGround ?? modePalette.ground,
                              '--tile-surface': modePalette.surface,
                            } as CSSProperties
                          }
                        >
                          <span className="branding-theme-swatch-nav" />
                          <span className="branding-theme-swatch-body" />
                        </span>
                        <span className="branding-theme-label">{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <Dropdown
                  ariaLabel={say('theme')}
                  disabled={disabled}
                  value={draft.preset ?? reply.themes[0]!.id}
                  items={reply.themes.map((item) => ({ value: item.id, label: item.label }))}
                  onValueChange={(next) => set({ preset: next, palette: undefined })}
                />
              )
            }
          </Field>
        )}
        {allowed('palette') && chosen.palettes?.length ? (
          <Field label={say('palette')} problem={problemFor('palette')} size="sm" group>
            <Dropdown
              ariaLabel={say('palette')}
              disabled={disabled}
              value={draft.palette ?? chosen.defaultPalette ?? 'default'}
              items={[{ value: 'default', label: chosen.label }, ...chosen.palettes.map((item) => ({ value: item.id, label: item.label }))]}
              onValueChange={(next) => set({ palette: next })}
            />
          </Field>
        ) : null}
        {showDensityOrCornerPair && (
          <div className="branding-form-grid-pair">
            {allowed('radius') && (
              <Field label={say('corner')} problem={problemFor('radius')} size="sm" group>
                <Dropdown
                  ariaLabel={say('corner')}
                  disabled={disabled}
                  value={draft.radius ?? ''}
                  items={[
                    { value: '', label: say('appDefault') },
                    ...RADII.map((radius) => ({ value: radius, label: radius === '0px' ? say('square') : radius })),
                  ]}
                  onValueChange={(next) => set({ radius: next || undefined })}
                />
              </Field>
            )}
            {allowed('density') && (
              <Field label={say('density')} problem={problemFor('density')} size="sm" group>
                <Dropdown
                  ariaLabel={say('density')}
                  disabled={disabled}
                  value={draft.density ?? ''}
                  items={[
                    { value: '', label: say('appDefault') },
                    { value: 'compact', label: say('compact') },
                    { value: 'comfortable', label: say('comfortable') },
                    { value: 'spacious', label: say('spacious') },
                  ]}
                  onValueChange={(next) => set({ density: (next || undefined) as ThemeDensity | undefined })}
                />
              </Field>
            )}
          </div>
        )}
        {allowed('font') && (
          <Field label={say('font')} problem={problemFor('font')} size="sm" group>
            <Dropdown
              ariaLabel={say('font')}
              disabled={disabled}
              value={draft.font ?? ''}
              items={[
                { value: '', label: say('appDefault') },
                ...brandingFonts(declaration).map((font) => ({ value: font.id, label: font.id })),
              ]}
              onValueChange={(next) => set({ font: next || undefined })}
            />
          </Field>
        )}
        {editor && (
          <footer className="form-actions">
            <p className="branding-form-status" role="status">
              {message}
            </p>
            <div className="branding-form-action-buttons">
              <Button
                variant="secondary"
                size="sm"
                disabled={phase === 'saving'}
                onClick={() => {
                  setDraft({ ...reply.branding });
                  setUpload(undefined);
                  setDarkUpload(undefined);
                  setIconUpload(undefined);
                  setMessage('');
                  setRefused([]);
                }}
              >
                {say('reset')}
              </Button>
              <Button variant="primary" size="sm" type="submit" disabled={phase === 'saving' || problems.length > 0}>
                {phase === 'saving' ? say('saving') : say('save')}
              </Button>
            </div>
          </footer>
        )}
      </form>

      <section className="branding-preview" aria-label={say('preview')} style={preview} data-density={draft.density || undefined}>
        <div className="branding-card-head">
          <div className="branding-card-head-meta">
            <h3>{say('livePreview')}</h3>
          </div>
          <div className="branding-preview-tabs" role="group" aria-label={say('previewModeLabel')}>
            <button
              type="button"
              className="branding-preview-tab"
              aria-pressed={previewMode === 'desktop'}
              onClick={() => setPreviewMode('desktop')}
            >
              {say('previewDesktop')}
            </button>
            <button
              type="button"
              className="branding-preview-tab"
              aria-pressed={previewMode === 'signin'}
              onClick={() => setPreviewMode('signin')}
            >
              {say('previewSignIn')}
            </button>
          </div>
        </div>

        <div className="branding-preview-canvas">
          <div className="branding-preview-chrome" aria-hidden="true">
            <span className="branding-preview-dots">
              <i />
              <i />
              <i />
            </span>
            <span className="branding-preview-url">{`app.mistri.io/${slugFor(name)}`}</span>
          </div>

          {previewMode === 'desktop' ? (
            <div className="branding-preview-workspace">
              <aside className="branding-preview-sidebar">
                <div className="branding-preview-brand">
                  <span className="branding-preview-mark">
                    {logo ? (
                      <img src={isDark && darkLogo ? darkLogo : logo} alt="" width={96} height={24} />
                    ) : (
                      <span className="branding-preview-monogram" aria-hidden="true">
                        {monogram}
                      </span>
                    )}
                  </span>
                  <strong>{name}</strong>
                </div>
                <nav className="branding-preview-nav-list" aria-label={say('previewShell')}>
                  <span className="branding-preview-nav" data-current>
                    {say('sampleNav')}
                  </span>
                  <span className="branding-preview-nav">{say('sampleOther')}</span>
                </nav>
              </aside>
              <div className="branding-preview-main">
                <div className="branding-preview-topbar">
                  <span className="branding-preview-topbar-title">{say('sampleNav')}</span>
                  <span className="branding-preview-search" aria-hidden="true">
                    {say('previewSearchPlaceholder')}
                  </span>
                </div>
                <div className="branding-preview-head">
                  <strong>{recordTitle}</strong>
                  <span className="branding-preview-button">{say('sampleAction')}</span>
                </div>
                <div className="branding-preview-stat" role="group" aria-label={say('previewStat')}>
                  <span>{say('sampleStat')}</span>
                  <strong>128</strong>
                  <span className="branding-preview-bars" aria-hidden="true">
                    {[40, 64, 52, 80, 70].map((height, index) => (
                      <i key={index} style={{ height: `${height}%` }} />
                    ))}
                  </span>
                </div>
                <div className="branding-preview-records" role="group" aria-label={say('previewRecord')}>
                  <div className="branding-preview-records-head">
                    <span>{say('previewAccountCol')}</span>
                    <span>{say('previewStatusCol')}</span>
                  </div>
                  <div className="branding-preview-record-row">
                    <strong>{recordTitle}</strong>
                    <span className="branding-preview-pill">{say('sampleStatus')}</span>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="branding-preview-signin-pane">
              <div className="branding-preview-signin-card">
                <div className="branding-preview-brand">
                  <span className="branding-preview-mark">
                    {logo ? (
                      <img src={isDark && darkLogo ? darkLogo : logo} alt="" width={96} height={24} />
                    ) : (
                      <span className="branding-preview-monogram" aria-hidden="true">
                        {monogram}
                      </span>
                    )}
                  </span>
                  <strong>{name}</strong>
                </div>
                <strong>{say('previewSignInTitle', { name })}</strong>
                <p>{say('previewSignInNote')}</p>
                <div className="branding-preview-signin-input" aria-hidden="true">
                  {say('previewSignInEmail')}
                </div>
                <span className="branding-preview-button">{say('previewSignInAction')}</span>
              </div>
              <div className="branding-preview-email" role="group" aria-label={say('previewEmail')}>
                <div className="branding-preview-email-head">
                  {logo ? <img src={logo} alt="" width={96} height={24} /> : <strong>{name}</strong>}
                </div>
                <p>{say('sampleEmailLine')}</p>
                <span className="branding-preview-button">{say('sampleEmailButton')}</span>
              </div>
            </div>
          )}
        </div>

        <footer className="branding-preview-foot">
          <span className="branding-preview-foot-meta">
            <span>{say('previewMetaTheme', { theme: chosen.label })}</span>
            <span aria-hidden="true">·</span>
            <span>{say('previewMetaAccent', { accent: palette.accent })}</span>
          </span>
          <span>{say('previewShellScale')}</span>
        </footer>
      </section>
    </div>
  );
}
