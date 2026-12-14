import type { APIRoute } from 'astro';

// Build each chapter illustration once. The page uses the SVG as a mask in both themes.
export function getStaticPaths() {
  return [0, 1, 2, 3].map((variant) => ({ params: { variant: String(variant) } }));
}

function weave(t: number) {
  const points = Array.from({ length: 128 }, (_, i) => {
    const a = (Math.PI * i) / 64;
    const x = 74 * Math.sin(a) + 15 * Math.cos(a + t * 4);
    const y = 35 * Math.sin(2 * a) + 26 * Math.sin(t * 6 + a);
    return x.toFixed(1) + ',' + y.toFixed(1);
  });
  return '<path d="M' + points.join(' ') + 'Z"/>';
}

function line(variant: string, t: number) {
  if (variant === '1') return weave(t);
  if (variant === '2') {
    return `<path d="M${-82 + 75 * t} ${5 - 62 * t} C${43 - 65 * t} ${-57 - 19 * t} ${-51 + 102 * t} ${80 - 36 * t} ${82 - 64 * t} ${-12 + 66 * t} C${21 + 30 * t} ${39 - 75 * t} ${-45 + 13 * t} ${94 - 58 * t} ${-82 + 75 * t} ${5 - 62 * t}Z"/>`;
  }
  const narrow = variant === '0';
  return `<ellipse rx="${79 - t * 5}" ry="${narrow ? 18 + t * 8 : 38 - t * 23}" transform="rotate(${narrow ? -53 + t * 168 : -15 + t * 123})"/>`;
}

export const GET: APIRoute = ({ params }) => {
  const lines = Array.from({ length: 44 }, (_, i) => `<g opacity="${(0.54 + i / 135).toFixed(2)}">${line(params.variant!, i / 43)}</g>`);
  return new Response(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-100 -84 200 168" fill="none" stroke="black" stroke-width=".9">${lines.join('')}<path d="M-93-62h10m-5-5v10 M83 62h10m-5-5v10" opacity=".5"/></svg>`,
    { headers: { 'Content-Type': 'image/svg+xml' } },
  );
};
