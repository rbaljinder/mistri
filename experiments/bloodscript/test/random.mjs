/** Random pages and random props for them, from a seed: what the parity test compares over. */
export function random(seed) {
  let s = seed >>> 0;
  const next = () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0), (s ^ (s >>> 13)) >>> 0);
  const upTo = (n) => next() % n;
  return { upTo, pick: (list) => list[upTo(list.length)], chance: (n) => upTo(n) === 0 };
}

const WORDS = ['', 'a', '<b>', '"q"', "it's", '&amp;', 'naïve ☂', '\n', ' x ', '0', '$name', '{y}', '\\', '🚗'];
const NUMBERS = [0, -0, 1, -1, 0.1, 2.5, 1e21, 1e-7, 123456789.125, -0.001, 1.005, 1234567, 0.5, 1.5, 1e300, 5e-324, 99.995];
const URLS = ['', '/a', '/b?x=1&y=2', 'javascript:alert(1)', ' java\nscript:x', 'https://x.test/"', 'data:image/png;base64,AA'];

export const props = (r) => ({
  t: r.pick(WORDS),
  u: r.pick(URLS),
  n: r.upTo(5) - 1,
  f: r.pick(NUMBERS),
  b: r.chance(2),
  mt: r.pick([undefined, null, ...WORDS]),
  mn: r.pick([undefined, null, 0, 7]),
  list: Array.from({ length: r.upTo(4) }, () => ({ name: r.pick(WORDS), size: r.upTo(3), note: r.pick([undefined, null, 'n', '']) })),
  words: Array.from({ length: r.upTo(4) }, () => r.pick(WORDS)),
});

const quote = (s) => `"${s.replace(/[\\"{]/g, '\\$&').replace(/\n/g, '\\n')}"`;

/** A page of `count` components, each drawing something else from the same props. */
export function page(seed, count) {
  const r = random(seed);
  const text = (d, item) =>
    r.pick([
      () => quote(r.pick(WORDS)),
      () => 't',
      () => (item ? 'it.name' : 't'),
      () => '"{t}"',
      () => '"{t}{n}"',
      () => `"${r.pick(['', 'x ', '&'])}{f}${r.pick(['', '<'])}"`,
      () => '(mt ?? t)',
      () => `(mt ?? ${quote(r.pick(WORDS))})`,
      () => 'group(n * 1234567)',
      () => `fixed(f, ${r.upTo(4)})`,
      () => 'join(words, ", ")',
      () => 'twice(t)',
      () => (d > 0 ? `(${bool(d - 1, item)} ? ${text(d - 1, item)} : ${text(d - 1, item)})` : 't'),
    ])();
  const int = (item) => r.pick(['n', '3', 'n + 1', '(-n)', 'len(list)', 'n % 2', item ? 'it.size' : 'n']);
  const number = () => r.pick(['f', '2.5', 'n / 2', 'f + n', '-f', '(mn ?? 1)']);
  const bool = (d, item) =>
    r.pick([
      () => 'b',
      () => 'true',
      () => `${int(item)} > ${int(item)}`,
      () => `${number()} <= ${int(item)}`,
      () => `t ${r.pick(['==', '!='])} ${text(0, item)}`,
      () => (d > 0 ? `(!b && ${bool(d - 1, item)})` : '!mt'),
      () => (d > 0 ? `(mn || ${bool(d - 1, item)})` : 'b'),
    ])();
  const attributes = (tag, item) => {
    const all = {
      class: () => text(1, item),
      id: () => r.pick([text(1, item), int(item), number()]),
      title: () => r.pick(['mt', text(1, item)]),
      hidden: () => bool(1, item),
      tabIndex: () => int(item),
      'aria-hidden': () => bool(1, item),
      'style.color': () => r.pick(['mt', text(1, item)]),
      'style.background-color': () => r.pick(['u', '"\u00a0red\ufeff "', 'mt']),
      'style.width': () => '"{n}px"',
      'data-x': () => r.pick([text(1, item), number(), 'mn', bool(0, item)]),
      draggable: () => bool(0, item),
      ...(tag === 'a' && { href: () => r.pick(['u', '"/x/{n}"', 'mt']), download: () => r.pick(['b', 'mt', 't']) }),
      ...(tag === 'img' && {
        src: () => r.pick(['u', '"/i{n}.png"', '"/i.png"', 'mt']),
        alt: () => text(0, item),
        loading: () => r.pick(['"lazy"', '"eager"', 'b ? "lazy" : "eager"']),
        srcSet: () => r.pick(['u', 'mt']),
        sizes: () => r.pick(['mt', '"50vw"']),
        fetchPriority: () => r.pick(['"high"', '"low"', '"auto"']),
        crossOrigin: () => r.pick(['"anonymous"', '"use-credentials"', '""']),
        referrerPolicy: () => '"origin"',
      }),
      ...(tag === 'input' && {
        name: () => text(0, item),
        type: () => r.pick(['"text"', '"checkbox"']),
        checked: () => bool(0, item),
        value: () => r.pick(['t', 'n', 'mt']),
        size: () => int(item),
        required: () => bool(0, item),
        readOnly: () => 'true',
      }),
      ...(tag === 'button' && {
        name: () => 't',
        value: () => 't',
        disabled: () => bool(0, item),
        formAction: () => 'u',
        formMethod: () => '"post"',
      }),
      ...(tag === 'form' && { action: () => 'u', method: () => '"post"', noValidate: () => bool(0, item), encType: () => 't' }),
      ...(tag === 'svg' && { viewBox: () => '"0 0 1 1"', strokeWidth: () => number(), width: () => int(item) }),
      ...(tag === 'td' && { colSpan: () => int(item), rowSpan: () => int(item) }),
      ...(tag === 'label' && { for: () => text(0, item) }),
      ...(tag === 'video' && { autoPlay: () => 'b', muted: () => 'b', playsInline: () => 'b', src: () => 'u' }),
    };
    return Object.keys(all)
      .map((k) => [r.upTo(1000), k])
      .sort((a, b) => a[0] - b[0])
      .slice(0, r.upTo(5))
      .map(([, k]) => ` ${k}=${all[k]()}`)
      .join('');
  };
  const nodes = (d, item) => Array.from({ length: r.upTo(d > 0 ? 5 : 3) }, () => node(d, item)).join('\n');
  const node = (d, item) => {
    const drawn = () =>
      `= ${r.pick([() => text(1, item), () => text(1, item), () => int(item), number, () => 'mt', () => 'mn', () => (item ? 'it.note' : 't')])()}`;
    if (d === 0) return drawn();
    return r.pick([
      drawn,
      drawn,
      () => {
        const tag = r.pick(['div', 'span', 'p', 'a', 'button', 'form', 'svg', 'td', 'label', 'video', 'picture', 'strong']);
        return `${tag}${attributes(tag, item)}${r.chance(6) ? '' : ` {\n${nodes(d - 1, item)}\n}`}`;
      },
      () => {
        const tag = r.pick(['img', 'img', 'input', 'br', 'hr']);
        return `${tag}${attributes(tag, item)}`;
      },
      () =>
        `if ${bool(1, item)} {\n${nodes(d - 1, item)}\n}${r.chance(2) ? '' : ` else ${r.chance(3) ? `if ${bool(0, item)} { ${node(d - 1, item)} }` : `{\n${nodes(d - 1, item)}\n}`}`}`,
      () => `if mt { = mt\n"{mt}{t}"\nb title=mt { = mt } } else { ${nodes(d - 1, item)} }`,
      () => `if mn { = mn + 1 }`,
      () => `each it, at in list by "{at}" {\n${nodes(d - 1, true)}\n}`,
      () => `each word in words { = word }`,
      () =>
        `Frame label=${text(0, item)}${r.chance(2) ? ` tone=${r.pick(['mt', 't'])}` : ''}${r.chance(4) ? '' : ` {\n${nodes(d - 1, item)}\n}`}`,
      () => `Bare n=${r.pick(['n', 'f', '2'])}`,
    ])();
  };
  const TAKES = 't: text, u: text, n: int, f: number, b: bool, mt: text?, mn: int?, list: [Item], words: [text]';
  return `type Item { name: text  size: int  note: text? }
fn twice(of: text) -> text = "{of}{of}"
component Frame(label: text, tone: text?) { = label
  slot
  = tone
  i { slot } }
component Bare(n: number) { "n is " = n }
${Array.from({ length: count }, (_, i) => `component C${i}(${TAKES}) {\n${nodes(3, false)}\n}`).join('\n')}
`;
}
