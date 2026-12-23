#!/usr/bin/env node
/**
 * Builds a page: BloodScript to Blood and React, then Blood to WebAssembly and, when asked, a native binary.
 *
 *   node bs.mjs build PAGE.bs [--with FILE.blood]... [--out DIR] [--native]
 *   node bs.mjs check|tree|types|language ...      (the compiler's own commands)
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPILER = join(HERE, '.build', 'bs');

const runs = (bin) => spawnSync(bin, ['--version'], { encoding: 'utf8' });

function findBlood() {
  for (const bin of [process.env.BLOOD, 'blood', join(homedir(), '.blood', 'bin', 'blood')]) {
    if (bin && runs(bin).status === 0) return bin;
  }
  throw new Error('Blood is not installed: see the README, or set BLOOD to its path');
}

/** Blood 0.0.19 writes WebAssembly that Clang reads from version 19 on, whatever its own docs ask for. */
function findClang() {
  const named = process.env.BLOOD_CC;
  for (const bin of named ? [named] : ['clang', ...[23, 22, 21, 20, 19].map((v) => `clang-${v}`)]) {
    const major = Number(/clang version (\d+)/.exec(runs(bin).stdout ?? '')?.[1] ?? 0);
    if (major < 19) continue;
    const linker = [`wasm-ld-${major}`, 'wasm-ld'].find((l) => runs(l).status === 0);
    if (linker) return { BLOOD_CC: bin, BLOOD_WASM_LD: process.env.BLOOD_WASM_LD ?? linker };
  }
  throw new Error('no Clang 19 or newer with wasm-ld: install one (apt-get install clang-20 lld-20), or set BLOOD_CC');
}

const newest = (...dirs) =>
  Math.max(
    ...dirs.flatMap((dir) =>
      readdirSync(dir)
        .filter((f) => f.endsWith('.blood'))
        .map((f) => statSync(join(dir, f)).mtimeMs),
    ),
  );

/** The compiler, built when its source is newer than it. */
export function compiler() {
  if (!existsSync(COMPILER) || statSync(COMPILER).mtimeMs < newest(join(HERE, 'compiler'), join(HERE, 'runtime'))) {
    mkdirSync(dirname(COMPILER), { recursive: true });
    blood(['build', 'bs.main', '-o', COMPILER], HERE);
  }
  return COMPILER;
}

function blood(args, cwd) {
  const made = spawnSync(findBlood(), args, { cwd, encoding: 'utf8', env: { ...process.env, ...findClang() } });
  if (made.status !== 0) throw new Error(`blood ${args.slice(0, 2).join(' ')} failed:\n${made.stdout}${made.stderr}`);
}

/** @returns {{ dir: string, name: string }} */
export function build(page, { withFiles = [], out, native = false } = {}) {
  const name = basename(page).replace(/\..*$/, '');
  const dir = resolve(out ?? join(HERE, 'dist', name));
  const work = join(dir, 'blood');
  // Only what a build before this one wrote.
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  execFileSync(compiler(), ['page', page, dir], { stdio: ['ignore', 'inherit', 'inherit'] });
  cpSync(join(dir, `${name}.blood`), join(work, `${name}.blood`));
  rmSync(join(dir, `${name}.blood`));
  cpSync(join(HERE, 'runtime', 'page.blood'), join(work, 'bs_page.blood'));
  for (const file of withFiles) cpSync(file, join(work, basename(file)));
  writeFileSync(
    join(work, 'package.blood'),
    `Package {\n    name: "${name}"\n    src: "."\n    entry: "${name}.main"\n    ffi: Ffi { symbols: ["bs_*"] }\n}\n`,
  );
  blood(['build', name, '--cdylib', '--target', 'wasm32-unknown-unknown', '-o', join(dir, `${name}.wasm`)], work);
  if (native) blood(['build', `${name}.main`, '-o', join(dir, name)], work);
  return { dir, name };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [verb, ...rest] = process.argv.slice(2);
  try {
    if (verb !== 'build') process.exit(spawnSync(compiler(), process.argv.slice(2), { stdio: 'inherit' }).status ?? 1);
    const options = { withFiles: [], native: false };
    let page;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--with') options.withFiles.push(rest[(i += 1)]);
      else if (rest[i] === '--out') options.out = rest[(i += 1)];
      else if (rest[i] === '--native') options.native = true;
      else page = rest[i];
    }
    if (!page) throw new Error('which page? node bs.mjs build PAGE.bs');
    const { dir } = build(page, options);
    console.log(`built ${dir}`);
  } catch (error) {
    // The compiler has already said what is wrong with a page.
    if (error.status === undefined) console.error(error.message);
    process.exit(1);
  }
}
