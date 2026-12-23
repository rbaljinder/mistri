# BloodScript

An experiment, not a part of mistri: nothing here ships in a package, and nothing in mistri imports it.

[Blood](https://github.com/anomalyco/blood) as a script. A `.bs` file is ordinary Blood with its statements left loose.
It is compiled the first time it runs and started from a cache after that; nothing is interpreted.

```
#!/usr/bin/env bs
// Greets whoever is named, or everyone.
struct Tally { greeted: u64 }

fn greet(name: str) { say("Hello, $name!") }

fn all(names: [str]) -> Tally {
    for name in names { greet(name) }
    Tally { greeted: names.len() }
}

let done = if args.is_empty() { all(["everyone"]) } else { all(args) }
say("${done.greeted} greeted on ${sh"uname -s".text()?}")
```

Blood is pre-alpha and changes without notice. This was built against **0.0.19**.

## Scripts

All of Blood is there, typed and checked as it always is, without `main`, `provide`, or a `needs` on each function. A
mistake is placed at its line in the script. Added to it:

| | |
|---|---|
| `args` | the script's arguments |
| `say(x)`, `input()?`, `read(path)?`, `write(path, text)?`, `env(name)` | output, what is piped in, files, the environment |
| `sh"git push $branch".run()?` | runs a command; the script stops unless it ends with 0 |
| `.text()?`, `.code()?` | what the command wrote, or how it ended |
| `stop("why")?`, `return 3` | ends the script, saying why, or with a status |
| `import "stock.blood"`, `import "listing.page.bs"` | Blood from another file, or a page |

No shell reads `sh"…"`: `$branch` is one argument whatever is in it. A pipe names its shell, `sh"sh -c 'ls | wc -l'"`.

A new script is ready in about 1.4 s once Blood has compiled one on the machine (the very first takes several seconds),
and starts in about 10 ms after that. Built scripts are kept in `~/.cache/bloodscript`, which can be deleted at any time.

[`examples/outline.bs`](examples/outline.bs) makes a small DSL inside a script, from functions whose last argument is a
block. [`examples/stock.bs`](examples/stock.bs) draws a page from a JSON file.

## Pages

The page language is a DSL on top, as `build.gradle.kts` is on `.kts`: a file called `NAME.page.bs`.

```
type Vehicle { id: int  title: text  priceCents: int  note: text? }

use money(cents: int) -> text from "shop.money"      // a function in ordinary Blood

component Listing(vehicle: Vehicle, saved: bool, onSave: action?) {
  article id="v-{vehicle.id}" {
    h1 { = vehicle.title }
    p class="price" { = money(vehicle.priceCents) }
    if vehicle.note { p { = vehicle.note } }         // inside, `note` is no longer optional
    button aria-pressed=saved onClick=onSave { = saved ? "Saved" : "Save" }
  }
}
```

`= value` draws a value and `"text {value}"` a text. `if`/`else`, `each item, i in list by key`, `slot` (the block a
component was given) and `fn` are the rest of it, and `style.background-color=…` writes one property of a style; `bs language` prints the whole language, and
[`examples/listing.page.bs`](examples/listing.page.bs) uses all of it. Types are `text`, `int`, `number`, `bool`, `action`,
`[T]`, `T?` and the ones a page declares. The functions built in are `len`, `join`, `fixed` and `group`.

```sh
node bs.mjs build examples/listing.page.bs --with examples/shop.blood --native
dist/listing/listing Listing < examples/listing.json      # the native binary
```

`dist/listing/` then holds `listing.wasm`, `listing.js` and `listing.d.ts` (React), `listing.json` (what the host needs
to know) and `blood/`, the Blood that was compiled.

```js
import { loadPage } from './host.mjs';
const page = await loadPage(wasmBytes, manifest);
const html = page.draw('Listing', props); // then hydrateRoot(root, <Listing {...props} />) in the browser
```

A page that calls Blood functions hands the module to its React twin once, `connect(page)`, before hydrating: the
browser calls the same compiled function rather than a second copy of it.

### With Blood

- `use name(…) -> type from "pkg.fn"` calls a Blood function, and `type Name from "pkg.Struct" { … }` reads a Blood
  struct (which derives `std.Json`). Blood's compiler checks that they are what the page says.
- A component is a `pub fn` over a plain struct, and `dist/<page>/blood` is a Blood package. A Blood program depends
  on it and calls `listing.ListingProps { … }.html()`: [`examples/brochure`](examples/brochure/brochure.blood).

### In mistri

[`mistri/room.page.bs`](mistri/room.page.bs) is mistri's public room (`PublicRoom.tsx`), which draws every list and
record a signed-out visitor is sent. `mistri/hook.mjs` has a built mistri use it, with no change to mistri. On the
Forecourt fixture all 60 vehicles, the Vehicles list and the Dealers list come out the same, byte for byte.

| Forecourt, median | React | BloodScript |
|---|---|---|
| drawing a vehicle | 0.21 ms | 0.05 ms |
| drawing the list | 1.05 ms | 0.38 ms |
| the whole request, a vehicle | 50.7 ms | 51.8 ms |
| the whole request, the list | 43.1 ms | 42.1 ms |

**Drawing is not what a visitor waits for**: it is under 3% of the request, and the difference is lost in the noise. The
rest is mistri's own work around the page: reading, the row policy, and the data the client starts from.

## A language of your own

For a DSL with words of its own rather than Blood's, list the words. The kit parses its sources, places every mistake, and
writes the tree as JSON with TypeScript types for it.

```
language form
start top

// A form.
top form = name:name body:{part}

// One thing asked.
part field = name:name ":" of:type [required when:expr]
part = value:expr
```

A line is `GROUP WORD = what follows`. A slot is `name:KIND`, where a kind is `name`, `expr`, `type`, `params`, `attrs` or
a block `{group}`; `[…]` is optional; anything else is written as it stands. The word `_` is any word, and a line with no
word is a statement that is only a value.

```sh
bs tree examples/form.lang examples/lead.form   # the tree, as JSON
bs types examples/form.lang                      # its TypeScript types
```

What the tree means is then yours to write, in any language. The page language is that, in Blood: `compiler/page.blood`
checks the tree, `blood.blood` and `react.blood` write it out.

## Set up

Blood's installer, and `bs` built from this folder:

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/v0.0.19/tools/install/install.sh
sh install.sh --version 0.0.19
node bs.mjs language > /dev/null              # builds .build/bs
ln -s "$PWD/.build/bs" ~/.local/bin/bs        # or any folder on PATH
```

Building `bs` and pages also asks for Clang 19 or newer with its `wasm-ld` (`apt-get install clang-20 lld-20`): Blood asks
for 16, but the WebAssembly it writes uses an LLVM 19 instruction flag. Running scripts needs only Blood.

## Tests

From the repository's own `npm ci`, for React:

```sh
node bs.mjs language > /dev/null && node --test test/*.test.mjs   # builds `bs` once, then the suites
blood test                                                        # the kit and the page runtime
node bench.mjs                                                    # against renderToString
node mistri/bench.mjs                                             # in Forecourt
```

`test/parity.test.mjs` holds pages to React: it writes 80 random pages, draws each 40 times over random props, and compares
every byte with `renderToString` from the React twin. `BS_SEED` picks other pages. `test/forecourt.test.mjs` asks for Node 24
and mistri built (`npm run build`), and is skipped without them.

## What it does not do

- **Scripts**: a function cannot use a `let` of the script around it, so pass it in. No Windows, and nothing but Linux has
  been tried. A Blood import that disagrees with a page's `use` is reported against the Blood that was written, not the page.
- **DSLs from a `.lang` file** end at the tree: a script cannot import one yet.
- **Pages do not run a React component you already have.** A page is written in BloodScript, with no hooks and no state of
  its own; state lives in the React component around it, which passes values and actions in.
- No `select`, `textarea`, `pre`, `<head>` elements, custom elements or raw HTML. Each is refused by name.
- No streaming and no Suspense: a page is drawn whole.
- `int` is 64 bits in Blood and a double in JavaScript, so sums past 2^53 differ. One past 2^63 traps, which costs that
  drawing; the host starts a fresh instance for the next.
- The compiler stops at the first mistake.
