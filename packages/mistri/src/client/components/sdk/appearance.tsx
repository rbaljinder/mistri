/**
 * First-class appearance controls for `layout: 'bare'` apps and custom pages:
 * - `<ThemeToggleButton />`: compact 1-click light/dark toggle button.
 * - `<AppearanceSection />`: ready-made Color mode, Look preset, Palette, and Density controls.
 * - `<AppearanceMenu />`: toolbar popover button wrapping `<AppearanceSection />`.
 *
 * Every control delegates to `useLookControls()`, which reads and writes Mistri's
 * own theme, visual-theme, palette, and density stores (`mistri.theme`,
 * `mistri.visual-theme`, `mistri.visual-palettes`, `mistri.density`) so `bare`
 * pages stay 100% synced with Mistri's pre-paint boot script and non-bare views.
 */
import { Button, Dropdown, Popover, type ButtonSize, type ButtonVariant } from '@mistriwork/ui';
import { Row, SegmentedControl, Stack, Text } from '@mistriwork/ui/primitives.js';
import { useLookControls } from './hooks.js';
import type { UiLook, UiThemeMode } from './context.js';
import { say } from '../../copy/components/components/sdk/appearance.js';

export interface ThemeToggleButtonProps {
  /** Button size (`'sm'` or `'md'`; defaults to `'sm'`). */
  readonly size?: ButtonSize;
  /** Button variant (defaults to `'ghost'`). */
  readonly variant?: ButtonVariant;
  /** Show the mode word beside the icon. */
  readonly showLabel?: boolean;
  /** Override accessible / visible label. */
  readonly label?: string;
  readonly disabled?: boolean;
  readonly className?: string;
}

function SunGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MoonGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M13.2 9.9A5.4 5.4 0 0 1 6.1 2.8a5.5 5.5 0 1 0 7.1 7.1Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  );
}

/** Compact 1-click light/dark toggle synced with Mistri's `mistri.theme` store. */
export function ThemeToggleButton({
  size = 'sm',
  variant = 'ghost',
  showLabel = false,
  label,
  disabled,
  className,
}: ThemeToggleButtonProps) {
  const controls = useLookControls();
  const isDark = controls.resolvedMode === 'dark';
  const actionLabel = label ?? (isDark ? say('switchToLight') : say('switchToDark'));
  const visibleLabel = label ?? (isDark ? say('light') : say('dark'));

  return (
    <Button
      size={size}
      variant={variant}
      disabled={disabled || controls.darkOnly}
      aria-label={actionLabel}
      title={controls.darkOnly ? say('darkOnlyHint') : actionLabel}
      className={className}
      onClick={() => controls.toggleMode()}
    >
      {isDark ? <SunGlyph /> : <MoonGlyph />}
      {showLabel ? visibleLabel : null}
    </Button>
  );
}

interface AppearanceSectionLabels {
  readonly colorMode?: string;
  readonly system?: string;
  readonly light?: string;
  readonly dark?: string;
  readonly visualTheme?: string;
  readonly palette?: string;
  readonly density?: string;
  readonly compact?: string;
  readonly comfortable?: string;
  readonly spacious?: string;
  readonly reset?: string;
  readonly darkOnlyHint?: string;
}

export interface AppearanceSectionProps {
  /** Show the System / Light / Dark mode selector (default `true`). */
  readonly showMode?: boolean;
  /** Show the visual look preset picker when presets are offered (default `true`). */
  readonly showPreset?: boolean;
  /** Show the palette swatch picker when the active look offers >1 palette (default `true`). */
  readonly showPalette?: boolean;
  /** Show the Compact / Comfortable / Spacious density selector (default `true`). */
  readonly showDensity?: boolean;
  readonly labels?: AppearanceSectionLabels;
  readonly className?: string;
}

/** Ready-made appearance controls for bare-layout Settings modals and drawers. */
export function AppearanceSection({
  showMode = true,
  showPreset = true,
  showPalette = true,
  showDensity = true,
  labels,
  className,
}: AppearanceSectionProps) {
  const controls = useLookControls();

  const modeOptions: ReadonlyArray<{ value: UiThemeMode; label: string }> = [
    { value: 'system', label: labels?.system ?? say('system') },
    { value: 'light', label: labels?.light ?? say('light') },
    { value: 'dark', label: labels?.dark ?? say('dark') },
  ];

  const densityOptions: ReadonlyArray<{ value: UiLook['density']; label: string }> = [
    { value: 'compact', label: labels?.compact ?? say('compact') },
    { value: 'comfortable', label: labels?.comfortable ?? say('comfortable') },
    { value: 'spacious', label: labels?.spacious ?? say('spacious') },
  ];

  const modeLabel = labels?.colorMode ?? say('colorMode');
  const presetLabel = labels?.visualTheme ?? say('visualTheme');
  const paletteLabel = labels?.palette ?? say('palette');
  const densityLabel = labels?.density ?? say('density');

  return (
    <Stack gap="md" className={className}>
      {showMode ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {modeLabel}
          </Text>
          <SegmentedControl
            label={modeLabel}
            disabled={controls.darkOnly}
            value={controls.darkOnly ? 'dark' : controls.mode}
            options={modeOptions}
            onValueChange={(value) => {
              if (!controls.darkOnly) controls.setMode(value);
            }}
          />
          {controls.darkOnly ? (
            <Text size="xs" muted>
              {labels?.darkOnlyHint ?? say('darkOnlyHint')}
            </Text>
          ) : null}
        </Stack>
      ) : null}

      {showPreset && controls.presetsOffered && controls.presets.length > 0 ? (
        <Stack gap="xs">
          <Row justify="between" align="center">
            <Text size="sm" weight="medium">
              {presetLabel}
            </Text>
            {controls.overridden ? (
              <Button size="sm" variant="ghost" onClick={() => controls.resetPreset()}>
                {labels?.reset ?? say('reset')}
              </Button>
            ) : null}
          </Row>
          <Dropdown
            ariaLabel={presetLabel}
            value={controls.preset}
            onValueChange={(value) => controls.setPreset(value)}
            items={controls.presets.map((item) => ({
              value: item.value,
              label: item.label,
              swatches: [...item.swatches],
            }))}
          />
        </Stack>
      ) : null}

      {showPalette && controls.presetsOffered && controls.palettes.length > 1 ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {paletteLabel}
          </Text>
          <Dropdown
            ariaLabel={paletteLabel}
            value={controls.palette}
            onValueChange={(value) => controls.setPalette(value)}
            items={controls.palettes.map((item) => ({
              value: item.value,
              label: item.label,
              swatches: [...item.swatches],
            }))}
          />
        </Stack>
      ) : null}

      {showDensity ? (
        <Stack gap="xs">
          <Text size="sm" weight="medium">
            {densityLabel}
          </Text>
          <SegmentedControl
            label={densityLabel}
            value={controls.density}
            options={densityOptions}
            onValueChange={(value) => controls.setDensity(value)}
          />
        </Stack>
      ) : null}
    </Stack>
  );
}

export interface AppearanceMenuProps extends AppearanceSectionProps {
  /** Trigger button label (defaults to `'Appearance'`). */
  readonly label?: string;
  readonly size?: ButtonSize;
  readonly variant?: ButtonVariant;
  readonly align?: 'start' | 'center' | 'end';
  readonly side?: 'top' | 'bottom' | 'left' | 'right';
}

/** Compact toolbar button opening an anchored `<AppearanceSection />` popover. */
export function AppearanceMenu({
  label,
  size = 'sm',
  variant = 'ghost',
  align = 'end',
  side = 'bottom',
  showMode,
  showPreset,
  showPalette,
  showDensity,
  labels,
  className,
}: AppearanceMenuProps) {
  const triggerLabel = label ?? say('appearance');
  return (
    <Popover
      ariaLabel={triggerLabel}
      align={align}
      side={side}
      className={className}
      trigger={
        <Button size={size} variant={variant} aria-label={triggerLabel}>
          {triggerLabel}
        </Button>
      }
    >
      <AppearanceSection showMode={showMode} showPreset={showPreset} showPalette={showPalette} showDensity={showDensity} labels={labels} />
    </Popover>
  );
}
