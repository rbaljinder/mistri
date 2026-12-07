/**
 * Wave C (`v1.6.0`) embed & UI kit verification suite:
 * - C3: `UiKitProvider` isolation (`alone`) against global `installUiKit` mutations
 * - C4: Shadow DOM stylesheet adoption (`holdStyles(shadowRoot)`), late `adoptCss` propagation, and `usePopupHost` ShadowRoot containment
 */
import { useRef } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Button, installUiKit, UiKitProvider, usePopupHost } from '@mistriwork/ui';
import { adoptCss, holdStyles } from './styles.js';

afterEach(() => {
  cleanup();
  installUiKit(undefined);
  vi.restoreAllMocks();
});

describe('C3: UiKitProvider isolation', () => {
  it('isolates UiKitProvider alone={true} from globally installed UiKit slots', () => {
    installUiKit({
      Button: (props) => <button data-testid="global-kit-btn">{props.children}</button>,
    });

    const { rerender } = render(<Button>Default Global</Button>);
    expect(screen.getByTestId('global-kit-btn')).toHaveTextContent('Default Global');

    rerender(
      <UiKitProvider kit={{}} alone>
        <Button>Isolated Default</Button>
      </UiKitProvider>,
    );
    expect(screen.queryByTestId('global-kit-btn')).toBeNull();
    expect(screen.getByRole('button', { name: 'Isolated Default' })).toBeTruthy();

    rerender(
      <UiKitProvider kit={{ Button: (props) => <button data-testid="request-kit-btn">{props.children}</button> }} alone>
        <Button>Request Scoped</Button>
      </UiKitProvider>,
    );
    expect(screen.getByTestId('request-kit-btn')).toHaveTextContent('Request Scoped');
  });
});

describe('C4: Shadow DOM stylesheet adoption and popup containment', () => {
  it('adopts embed stylesheets inside a ShadowRoot without touching document and cleans up on release', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });

    const beforeDocStyles = document.querySelectorAll('style').length;
    adoptCss('.mistri-root { color: rgb(1, 2, 3); }');
    const release = holdStyles(shadow);

    const hasAdopted = 'adoptedStyleSheets' in shadow && Array.isArray(shadow.adoptedStyleSheets) && shadow.adoptedStyleSheets.length > 0;
    const hasFallbackTag = shadow.querySelectorAll('style[data-mistri-shadow-style]').length > 0;
    expect(hasAdopted || hasFallbackTag).toBe(true);
    expect(document.querySelectorAll('style').length).toBe(beforeDocStyles);

    // Late on-demand stylesheet propagates into the active ShadowRoot.
    adoptCss('.mistri-root .late-chunk { opacity: 1; }');
    const afterLateCount = hasAdopted
      ? shadow.adoptedStyleSheets.length
      : shadow.querySelectorAll('style[data-mistri-shadow-style]').length;
    expect(afterLateCount).toBeGreaterThanOrEqual(2);

    release();
    const afterReleaseCount = hasAdopted
      ? shadow.adoptedStyleSheets.length
      : shadow.querySelectorAll('style[data-mistri-shadow-style]').length;
    expect(afterReleaseCount).toBe(0);
    host.remove();
  });

  it('usePopupHost resolves a container inside ShadowRoot when trigger is mounted in Shadow DOM', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const inner = document.createElement('div');
    const portals = document.createElement('div');
    portals.className = 'mistri-portals';
    shadow.append(inner, portals);

    let resolved: HTMLElement | undefined;
    function Probe() {
      const ref = useRef<HTMLButtonElement>(null);
      resolved = usePopupHost(ref);
      return <button ref={ref}>Open</button>;
    }
    const { rerender } = render(<Probe />, { container: inner });
    rerender(<Probe />);
    expect(resolved).toBe(portals);
    host.remove();
  });
});
