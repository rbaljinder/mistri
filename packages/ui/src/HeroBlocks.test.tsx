import { afterEach, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Badge, IconRows, PhotoTiles } from './HeroBlocks.js';

afterEach(cleanup);

const photo = (n: number) => ({ src: `/p${n}.jpg`, alt: `Photo ${n}`, srcSet: `/p${n}.jpg 1x`, sizes: '50vw' });

test('a badge is a pill of words, with the icon before them when there is one', () => {
  const { container } = render(<Badge icon={<svg data-testid="mark" />}>Open to new clients</Badge>);
  const pill = container.querySelector('p[data-slot="badge"]')!;
  expect(pill).toHaveTextContent('Open to new clients');
  expect(pill).not.toHaveAttribute('data-dot');
  expect(pill.firstElementChild).toBe(screen.getByTestId('mark'));
  cleanup();
  const bare = render(<Badge>Just words</Badge>).container.querySelector('p[data-slot="badge"]')!;
  expect(bare.querySelector('svg')).toBeNull();
  expect(bare).not.toHaveAttribute('data-dot');
});

test('a semantic dot-pill badge sets data-dot="true" across tones and leaves untoned badges unchanged when omitted', () => {
  const { container } = render(
    <>
      <Badge tone="good" dot>
        Active
      </Badge>
      <Badge tone="warning" dot>
        Pending
      </Badge>
      <Badge tone="critical" dot>
        502 Failed
      </Badge>
      <Badge dot>Neutral dot</Badge>
      <Badge tone="info">No dot</Badge>
    </>,
  );
  const badges = [...container.querySelectorAll<HTMLSpanElement>('span[data-slot="badge"]')];
  expect(badges).toHaveLength(5);
  expect(badges[0]).toHaveAttribute('data-tone', 'good');
  expect(badges[0]).toHaveAttribute('data-dot', 'true');
  expect(badges[0]).toHaveTextContent('Active');
  expect(badges[1]).toHaveAttribute('data-tone', 'warning');
  expect(badges[1]).toHaveAttribute('data-dot', 'true');
  expect(badges[2]).toHaveAttribute('data-tone', 'critical');
  expect(badges[2]).toHaveAttribute('data-dot', 'true');
  expect(badges[3]).toHaveAttribute('data-tone', 'neutral');
  expect(badges[3]).toHaveAttribute('data-dot', 'true');
  expect(badges[4]).toHaveAttribute('data-tone', 'info');
  expect(badges[4]).not.toHaveAttribute('data-dot');
});

test.each([2, 3, 4])('%i tiles make a mosaic of that many, the first awaited and the rest lazy', (n) => {
  const { container } = render(<PhotoTiles tiles={Array.from({ length: n }, (_, i) => photo(i + 1))} />);
  const box = container.firstElementChild!;
  // How many tiles the box is cut into is said on it, for the stylesheet to lay the mosaic out by.
  expect(box).toHaveAttribute('data-slot', 'photo-tiles');
  expect(box).toHaveAttribute('data-count', String(n));
  const images = box.querySelectorAll('img');
  expect(images).toHaveLength(n);
  expect(images[0]).toHaveAttribute('fetchpriority', 'high');
  expect(images[0]).not.toHaveAttribute('loading');
  for (const image of [...images].slice(1)) {
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).not.toHaveAttribute('fetchpriority');
  }
  for (const image of images) expect(image).toHaveAttribute('decoding', 'async');
  expect(images[0]).toHaveAttribute('srcset', '/p1.jpg 1x');
  expect(images[0]).toHaveAttribute('sizes', '50vw');
  expect(images[0]).toHaveAttribute('alt', 'Photo 1');
});

test('one photo is no mosaic, and a fifth is cut off', () => {
  expect(render(<PhotoTiles tiles={[photo(1)]} />).container).toBeEmptyDOMElement();
  cleanup();
  expect(render(<PhotoTiles tiles={[]} />).container).toBeEmptyDOMElement();
  cleanup();
  const { container } = render(<PhotoTiles tiles={[1, 2, 3, 4, 5].map(photo)} />);
  expect(container.querySelectorAll('img')).toHaveLength(4);
  expect(container.firstElementChild).toHaveAttribute('data-count', '4');
});

test('icon rows are a list of an icon and a line, four at most', () => {
  const rows = ['One', 'Two', 'Three', 'Four', 'Five'].map((text) => ({ icon: <svg data-testid="row-icon" />, text }));
  const { container } = render(<IconRows rows={rows} />);
  const list = container.querySelector('ul[data-slot="icon-rows"]')!;
  const items = list.querySelectorAll('li');
  expect(items).toHaveLength(4);
  // The icon comes first and is out of the tree: the line beside it is what the row says.
  const first = items[0].firstElementChild!;
  expect(first).toHaveAttribute('aria-hidden', 'true');
  expect(first.firstElementChild).toBe(screen.getAllByTestId('row-icon')[0]);
  expect(items[0]).toHaveTextContent('One');
  expect(list).not.toHaveTextContent('Five');
});

test('no rows draw no list', () => {
  expect(render(<IconRows rows={[]} />).container).toBeEmptyDOMElement();
});
