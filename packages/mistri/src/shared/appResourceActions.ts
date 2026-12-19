/**
 * Resource action, New-form, declared-reference, and file-bucket block parsers,
 * extracted from `appResourceBlocks.ts` to keep resource manifest parsing below
 * the 1,500-line maintainability threshold.
 */
import { authoredValue } from '@mistriwork/engine/shared/autoValues.js';
import { SET_EXPRESSION, setExpression } from './appStamps.js';
import { parseInputs, commandInputAt } from '@mistriwork/engine/shared/appComponents.js';
import { LATER, type AppAction, type AppFileBucket, type AppFileDef, type AppForm } from './appModel.js';
import { RESERVED_NAMES, allowKeys, isRecord, plainRecord } from '@mistriwork/engine/shared/model.js';
import { maskQuoted } from '@mistriwork/engine/shared/maskQuoted.js';
import { commandFieldsDeep, parseAsks, parseCommandReference, recordColumnsIn, registeredCommand } from './command.js';
import { parseActionConfirm } from './appMachine.js';
import { COMPUTED_TYPES } from '@mistriwork/engine/shared/computed.js';
import { AUTHORED_FORM_KEYS, parseAppForm } from './formRules.js';
import { andQuery } from '@mistriwork/engine/shared/query.js';

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACTION_ID = /^[A-Za-z][A-Za-z0-9_]*$/;
const scalar = (v: unknown): v is string | number | boolean | null => v === null || ['string', 'number', 'boolean'].includes(typeof v);

/* A set expression as authored, `computed.date('today + 14 days')`: parsed
   here, its kind matching its constructor's; its column is judged with the
   catalog (appStamps.ts). */
function setExpressionValue(v: Record<string, unknown>, at: string): string {
  const keys = Object.keys(v);
  /* Text is no expression to set: a fixed text is written as itself, and a JSON member reads a column. */
  if (
    keys.length !== 2 ||
    typeof v.value !== 'string' ||
    !v.value.trim() ||
    v.type === 'text' ||
    !(COMPUTED_TYPES as readonly unknown[]).includes(v.type)
  ) {
    throw new Error(`${at} an object that is not computed.date('…'), computed.number('…') or computed.boolean('…').`);
  }
  const judged = setExpression(v.value.trim());
  if ('problem' in judged) throw new Error(`${at} ${judged.problem}`);
  if (judged.kind !== v.type)
    throw new Error(
      `${at} computed.${v.type}('${v.value.trim()}'), which comes to a ${judged.kind === 'boolean' ? 'yes-or-no' : judged.kind}: write computed.${judged.kind}('…').`,
    );
  return `${SET_EXPRESSION}${v.value.trim()}`;
}

/**
 * A command action's `given` ([action-given]): the command's own inputs its page supplies, left undrawn in its form.
 * A required one with no default can be filled by nothing but the page, so the action must be one only a page opens:
 * off the record's bar (`header: false`) and never offered for a selection, whose form no page fills.
 */
function parseGiven(a: Record<string, unknown>, command: ReturnType<typeof parseCommandReference>, here: string): string[] | undefined {
  if (a.given === undefined) return undefined;
  if (!Array.isArray(a.given) || !a.given.length || a.given.some((name) => typeof name !== 'string' || !name))
    throw new Error(`${here} has a "given" that is not a list of the command's input names, like given: ['step'] [action-given].`);
  const given = a.given as string[];
  const twice = given.find((name, index) => given.indexOf(name) !== index);
  if (twice) throw new Error(`${here} gives "${twice}" twice [action-given].`);
  for (const name of given) {
    const field = command.input.find((candidate) => candidate.name === name);
    if (!field)
      throw new Error(
        `${here} gives "${name}", which is not one of the command's inputs (${command.input.map((f) => f.name).join(', ') || 'it has none'}) [action-given].`,
      );
    if (field.required !== true || ('default' in field && field.default !== undefined)) continue;
    if (a.header !== false || a.bulk === true || a.bulk === 'each')
      throw new Error(
        `${here} gives "${name}", which the command requires and starts with no default, so only a page can fill it: ` +
          `say header: false${a.bulk === true || a.bulk === 'each' ? ' and leave bulk out' : ''}, so the record's bar and a selection never open a form that cannot be sent [action-given].`,
      );
  }
  return given;
}

/**
 * A resource's actions, keyed by id in the order they are drawn. The id is
 * the action's name everywhere else — a header's `primary`, a queue's
 * selector, a role's grant — so renaming a button's words renames nothing.
 */
export function parseActions(raw: unknown, at: string, derived = false): AppAction[] {
  const declared = plainRecord(
    raw,
    `${at}, "actions"`,
    "an object of action id to action, like { complete: action('Complete', { set: { completed: true } }) }",
  );
  return Object.entries(declared).map(([id, entry]) => {
    const here = `${at}, action "${id}"`;
    if (!ACTION_ID.test(id) || RESERVED_NAMES.has(id)) {
      throw new Error(`${here}: an action's id is a word of letters, digits and underscores that starts with a letter, like "markLost".`);
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${here} is not an object.`);
    const a = entry as Record<string, unknown>;
    allowKeys(
      a,
      [
        'label',
        'submitLabel',
        'command',
        'set',
        'when',
        'confirm',
        'bulk',
        'header',
        'reason',
        'inputs',
        'given',
        'asks',
        ...(derived ? ['labels', 'move', 'final'] : []),
      ],
      here,
      { enter: LATER.T8 },
    );
    if (typeof a.label !== 'string' || !a.label.trim()) throw new Error(`${here} has no "label".`);
    if (a.header !== undefined && typeof a.header !== 'boolean') throw new Error(`${here} has a "header" that is not true or false.`);
    /* Only the drawing reads it, so only `false` is carried: `true` is what every action already is. */
    const header = a.header === false ? { header: false } : {};
    if (a.submitLabel !== undefined && (typeof a.submitLabel !== 'string' || !a.submitLabel.trim() || a.submitLabel.trim().length > 60))
      throw new Error(`${here} has a "submitLabel" that is not text of at most 60 characters.`);
    const submitLabel = a.submitLabel === undefined ? {} : { submitLabel: (a.submitLabel as string).trim() };
    const finalFlag = derived && a.final === true ? { final: true as const } : {};
    if (a.command !== undefined) {
      if (Object.hasOwn(a, 'set')) throw new Error(`${here} cannot combine a command with set.`);
      if (Object.hasOwn(a, 'reason')) throw new Error(`${here} asks a reason, which a command collects through its own input.`);
      const command = parseCommandReference(a.command, here);
      /* A command that asks nothing runs on one click; `confirm` asks first. One with required inputs asks them in its
         form, which is already the question; one with only optional inputs may still declare `confirm`. */
      const confirm = parseActionConfirm(a.confirm, here);
      if (confirm && command.input.some((field) => field.required))
        throw new Error(
          `${here} confirms, but its command "${command.id}" asks for input in its form, which is already the confirmation; leave "confirm" out.`,
        );
      if (a.bulk !== undefined && typeof a.bulk !== 'boolean' && a.bulk !== 'each')
        throw new Error(`${here} has a "bulk" that is not true, false or 'each'.`);
      // A selection is one request only for a command built to name several
      // records in its envelope, receipt and audit; any other names one.
      if (a.bulk === true && command.targets !== 'many') {
        throw new Error(
          `${here} can offer "${command.id}" in bulk only when the command declares targets: 'many'; say bulk: 'each' to run it once per selected record.`,
        );
      }
      /* 'each' runs a one-record command once per selected record, opening its form once when it asks inputs;
         inputs that read a single target record, prepare from the tenant or reader, or spend held files cannot be shared. */
      if (a.bulk === 'each') {
        if (command.targets === 'many')
          throw new Error(`${here} says bulk: 'each', but "${command.id}" already names many records; say bulk: true.`);
        if (registeredCommand(command.id)?.hasInitial)
          throw new Error(
            `${here} says bulk: 'each', but "${command.id}" prepares initial values from its record; only inputs asked once for the whole selection may use bulk: 'each'.`,
          );
        for (const { field, path } of commandFieldsDeep(command.input)) {
          if (field.type === 'files' || field.type === 'signature')
            throw new Error(
              `${here} says bulk: 'each', but "${command.id}" takes ${field.type === 'files' ? 'files' : 'a signature'} ("${path}"), which a single submission commits once; declare targets: 'many' and bulk: true instead.`,
            );
          if (field.type === 'defined')
            throw new Error(`${here} says bulk: 'each', but "${command.id}" asks row-defined questions ("${path}"), which prepare reads.`);
          if (
            field.type !== 'group' &&
            field.type !== 'lines' &&
            field.when !== undefined &&
            /(?<![\w$.])(?:record|tenant)\./.test(maskQuoted(field.when))
          )
            throw new Error(
              `${here} says bulk: 'each', but "${command.id}" asks "${path}" when "${field.when}", which prepare reads per record or tenant.`,
            );
          if ((field.type === 'choice' || field.type === 'choices') && field.options.some((option) => option.when !== undefined))
            throw new Error(`${here} says bulk: 'each', but "${command.id}" narrows "${path}" by tenant profile at prepare time.`);
          if (field.type === 'reference' && field.query !== undefined && recordColumnsIn(field.query).length > 0)
            throw new Error(
              `${here} says bulk: 'each', but "${command.id}" narrows "${path}" by record.${recordColumnsIn(field.query)[0]}.`,
            );
          if (
            field.type !== 'group' &&
            typeof field.default === 'object' &&
            ('record' in field.default || 'tenant' in field.default || ('auto' in field.default && field.default.auto === 'me'))
          )
            throw new Error(`${here} says bulk: 'each', but "${command.id}" starts "${path}" from prepare (record, tenant or me).`);
        }
      }
      /* A component standing in one of the command's own inputs, in its form. */
      const inputs = parseInputs(a.inputs, here, { paths: true });
      const unknown = inputs && Object.keys(inputs).find((name) => !commandInputAt(command.input, name));
      if (unknown) {
        throw new Error(
          `${here} names an input component for "${unknown}", which is not one of the command's inputs (${command.input.map((field) => field.name).join(', ') || 'it has none'}).`,
        );
      }
      const given = parseGiven(a, command, here);
      const asks = parseAsks(a.asks, command.input, given, here);
      /* A machine's verb is offered from the states that leave (the machine wrote that condition). Any other button is
         offered where the command is, narrowed by the action's own `when` where it has one: the command's says where it
         may run, the action's where this button is worth drawing (a tenant's verbs that do not apply to it). */
      if (a.when !== undefined && (typeof a.when !== 'string' || !a.when.trim()))
        throw new Error(`${here} has a "when" that is not a condition like "status = new".`);
      const offered = !derived && a.when !== undefined ? (a.when as string).trim() : undefined;
      const registered = registeredCommand(command.id)?.when;
      const when = derived && a.when !== undefined ? (a.when as string).trim() : offered ? andQuery(registered, offered) : registered;
      // A machine's verb said differently from different states (machineActions): carried as the machine wrote it.
      const labels = derived && Array.isArray(a.labels) ? (a.labels as Array<{ when: string; label: string }>) : undefined;
      const move = derived && isRecord(a.move) ? (a.move as { column: string; edges: Array<{ from: string; to: string }> }) : undefined;
      return {
        id,
        label: a.label.trim(),
        ...submitLabel,
        command,
        ...(when === undefined ? {} : { when }),
        ...(offered === undefined ? {} : { offered }),
        ...(labels ? { labels } : {}),
        ...(move ? { move } : {}),
        ...(a.bulk === undefined ? {} : { bulk: a.bulk as boolean | 'each' }),
        ...(confirm ? { confirm } : {}),
        ...finalFlag,
        ...header,
        ...(inputs ? { inputs } : {}),
        ...(given ? { given } : {}),
        ...(asks ? { asks } : {}),
      };
    }
    if (a.inputs !== undefined) throw new Error(`${here} names "inputs", which only a command's form draws; a fixed update asks nothing.`);
    if (a.given !== undefined)
      throw new Error(`${here} names "given", which only a command's form leaves undrawn; a fixed update asks nothing.`);
    if (a.asks !== undefined) throw new Error(`${here} names "asks", which only a command's form reads; a fixed update asks nothing.`);
    if (!a.set || typeof a.set !== 'object' || Array.isArray(a.set) || !Object.keys(a.set).length) {
      throw new Error(
        `${here} has no "set" — the column → value it writes, like { "status": "working" } — and no "command": write it with action(label, { set }) or action(label, { command }).`,
      );
    }
    /* `now`, `today`, `me` and a constant expression are filled in as the
       server writes (appStamps.ts); the model carries an expression as its
       text after `=`, so a literal that starts with one is refused. */
    const set = Object.fromEntries(
      Object.entries(a.set as Record<string, unknown>).map(([k, v]) => {
        if (typeof v === 'string' && v.startsWith(SET_EXPRESSION)) {
          throw new Error(
            `${here} sets "${k}" to the text '${v}', which reads as an expression: write computed.date('…') ` +
              '(or .number, .boolean) for one, or another literal.',
          );
        }
        if (isRecord(v) && Object.hasOwn(v, 'value') && Object.hasOwn(v, 'type'))
          return [k, setExpressionValue(v, `${here} sets "${k}" to`)];
        return [k, authoredValue(v, `${here} sets "${k}", which`, ['now', 'today', 'me'])];
      }),
    );
    for (const [k, v] of Object.entries(set)) {
      if (!scalar(v))
        throw new Error(
          `${here} sets "${k}" to something that is not a string, number, boolean, null, now, today, me or computed.date('…').`,
        );
    }
    if (a.when !== undefined && (typeof a.when !== 'string' || !a.when.trim())) {
      throw new Error(`${here} has a "when" that is not a condition like "status = new".`);
    }
    const confirm = parseActionConfirm(a.confirm, here);
    if (a.bulk !== undefined && typeof a.bulk !== 'boolean') throw new Error(`${here} has a "bulk" that is not true or false.`);
    if (a.reason !== undefined && (typeof a.reason !== 'string' || !a.reason.trim() || a.reason.includes('.'))) {
      throw new Error(`${here} has a "reason" that is not a column of the resource.`);
    }
    if (a.reason !== undefined && a.bulk === true)
      throw new Error(`${here} asks a reason and is offered in bulk; a reason belongs to one record, so drop one.`);
    return {
      id,
      label: a.label.trim(),
      ...submitLabel,
      set: set as NonNullable<AppAction['set']>,
      ...(a.when === undefined ? {} : { when: (a.when as string).trim() }),
      ...(confirm === undefined ? {} : { confirm }),
      ...finalFlag,
      ...(a.bulk === undefined ? {} : { bulk: a.bulk as boolean }),
      ...header,
      ...(a.reason === undefined ? {} : { reason: (a.reason as string).trim() }),
    };
  });
}

export function parseForm(raw: unknown, at: string): AppForm {
  // Keep the manifest's established error for an unknown form key while the
  // shared parser owns strict capture and the richer semantic fields.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${at} has a "form" that is not an object.`);
  }
  /* Repeatable children are parsed and unit-tested behind the shared
     parser, and are not part of the public surface: named here so the key
     gets the reason rather than the "no such key" list. */
  allowKeys(raw as Record<string, unknown>, AUTHORED_FORM_KEYS, `${at}, "form"`, {
    children: 'is not part of an authored form',
    derived: "is said in defaults, as { from: 'reference.column' }",
  });
  /* The values filled in as the form opens are constants as written, and
     their words once read (autoValues.ts); the shared parser reads the words.
     A value from a referenced record (`{ from }`) is kept apart, as `derived`. */
  /* While an App is parsed whole, allowKeys notes a key the form does not take and goes on; the shared parser below
     would refuse that key a second time, with its own longer list (model.ts noteRefusedKeys). */
  const authored = (key: string) => (AUTHORED_FORM_KEYS as readonly string[]).includes(key) || /^[$_]/.test(key);
  const form = Object.keys(raw).every(authored)
    ? (raw as Record<string, unknown>)
    : Object.fromEntries(Object.entries(raw).filter(([key]) => authored(key)));
  if (!isRecord(form.defaults)) return parseAppForm(form, `${at}, "form"`);
  const entries = Object.entries(form.defaults);
  const from = (value: unknown) => isRecord(value) && Object.hasOwn(value, 'from');
  const defaults = Object.fromEntries(
    entries
      .filter(([, value]) => !from(value))
      .map(([column, value]) => [column, authoredValue(value, `${at}, "form": defaults "${column}"`)]),
  );
  const derived = entries.filter(([, value]) => from(value));
  for (const [column, value] of derived)
    if (Object.keys(value as object).length !== 1)
      throw new Error(`${at}, "form": defaults "${column}" takes { from: 'reference.column' } and nothing beside it.`);
  return parseAppForm(
    {
      ...form,
      defaults,
      ...(derived.length
        ? { derived: Object.fromEntries(derived.map(([column, value]) => [column, (value as { from: unknown }).from])) }
        : {}),
    },
    `${at}, "form"`,
  );
}

/**
 * Declared references (soft keys): column → `{ to, column? }`, the resource
 * it names and the column that is looked up by. Judged against the catalog
 * when the App loads (declaredReferences.ts); here, only its shape. A target
 * in another source is read in two steps rather than joined (stitched), and
 * what that cannot carry is judged there and in checkTenancy.
 */
export function parseReferences(
  raw: unknown,
  at: string,
  checkSlot: (name: string, where: string) => void,
): Record<string, { to: string; column?: string }> {
  const here = `${at}, "references"`;
  const declared = plainRecord(
    raw,
    here,
    "an object of column → { to, column? }, like references: { product_sku: { to: 'product', column: 'sku' } }",
  );
  const out: Record<string, { to: string; column?: string }> = {};
  for (const [column, value] of Object.entries(declared)) {
    const one = `${here} "${column}"`;
    if (!IDENTIFIER.test(column)) throw new Error(`${one}: a reference is keyed by the resource's own column.`);
    const rule = plainRecord(
      value,
      one,
      "{ to, column? }: the resource it names, and the column it is looked up by (absent, that resource's primary key)",
    );
    allowKeys(rule, ['to', 'column'], one);
    if (typeof rule.to !== 'string' || !rule.to.trim()) throw new Error(`${one} needs "to": the resource it names.`);
    const to = rule.to.trim();
    checkSlot(to, `${one}, "to"`);
    if (rule.column !== undefined && (typeof rule.column !== 'string' || !IDENTIFIER.test(rule.column.trim()))) {
      throw new Error(`${one} has a "column" that is not a column name of "${to}".`);
    }
    out[column] = { to, ...(typeof rule.column === 'string' ? { column: rule.column.trim() } : {}) };
  }
  return out;
}

/**
 * A file resource's `storage` and `bucket`: where new uploads go, and the
 * S3-compatible bucket they go to. Only the bucket's address is the App's;
 * its credentials are the server's environment (MISTRI_S3_*), so App
 * source — which every browser receives — never holds one. The bucket stays
 * named after uploads return to the database, because a row still names
 * its object until `mistri migrate files up` brings it back.
 */
export function parseFileStorage(declared: Record<string, unknown>, at: string): Pick<AppFileDef, 'storage' | 'bucket'> {
  const out: Pick<AppFileDef, 'storage' | 'bucket'> = {};
  if (declared.storage !== undefined) {
    if (declared.storage !== 'database' && declared.storage !== 'bucket')
      throw new Error(`${at}, "file" "storage" is 'database' or 'bucket'.`);
    out.storage = declared.storage;
  }
  if (declared.bucket !== undefined) {
    const raw = plainRecord(
      declared.bucket,
      `${at}, "file" "bucket"`,
      'an object { name, region?, endpoint?, pathStyle?, prefix?, presign? }',
    );
    allowKeys(raw, ['name', 'region', 'endpoint', 'pathStyle', 'prefix', 'presign'], `${at}, "file" "bucket"`);
    // S3's own rule for a bucket's name; R2, MinIO, B2 and Tigris keep to it.
    if (typeof raw.name !== 'string' || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(raw.name))
      throw new Error(`${at}, "file" "bucket" "name" must be a bucket name: 3 to 63 lowercase letters, digits, dots and hyphens.`);
    const bucket: AppFileBucket = { name: raw.name };
    if (raw.region !== undefined) {
      if (typeof raw.region !== 'string' || !/^[a-z0-9-]{1,32}$/.test(raw.region))
        throw new Error(`${at}, "file" "bucket" "region" must be a region name: us-east-1, auto.`);
      bucket.region = raw.region;
    }
    if (raw.endpoint !== undefined) {
      let endpoint: URL | undefined;
      try {
        endpoint = typeof raw.endpoint === 'string' ? new URL(raw.endpoint) : undefined;
      } catch {
        endpoint = undefined;
      }
      if (!endpoint || !/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
        throw new Error(`${at}, "file" "bucket" "endpoint" must be the provider's https:// address, with no credentials or query in it.`);
      bucket.endpoint = (raw.endpoint as string).replace(/\/+$/, '');
    }
    for (const flag of ['pathStyle', 'presign'] as const) {
      if (raw[flag] === undefined) continue;
      if (typeof raw[flag] !== 'boolean') throw new Error(`${at}, "file" "bucket" "${flag}" is true or false.`);
      bucket[flag] = raw[flag];
    }
    if (raw.prefix !== undefined) {
      if (
        typeof raw.prefix !== 'string' ||
        raw.prefix.length > 200 ||
        raw.prefix.startsWith('/') ||
        raw.prefix.includes('//') ||
        /[\p{Cc}\\]/u.test(raw.prefix)
      )
        throw new Error(
          `${at}, "file" "bucket" "prefix" must be a key prefix such as "files/", at most 200 characters, not starting with "/".`,
        );
      bucket.prefix = raw.prefix && !raw.prefix.endsWith('/') ? `${raw.prefix}/` : raw.prefix;
    }
    out.bucket = bucket;
  }
  if (out.storage === 'bucket' && !out.bucket) throw new Error(`${at}, "file" "storage: 'bucket'" needs the "bucket" it names.`);
  if (out.bucket && declared.object === undefined)
    throw new Error(`${at}, "file" "bucket" needs "object": the text column that holds each file's key in it.`);
  return out;
}
