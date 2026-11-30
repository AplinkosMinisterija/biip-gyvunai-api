// `@moleculer/database` hands a `$raw` value from a `query` (or a `filter`
// object) straight to knex `whereRaw`, so a `$raw` may only ever be built by
// server code. These keys are never copied from client params: `$raw` reaches
// SQL, the others can replace an object's prototype when params are merged.
const DROPPED_KEYS = new Set(['$raw', '__proto__', 'constructor', 'prototype']);

// Fields that only administrators read and write; their values are hidden from
// everyone else by `adminOnlyFieldValue` (types/functions.ts). For any other
// caller the gateway also removes them from the params everywhere a field can
// be named (see `omitAdminOnlyFields`), so the value can be neither written nor
// guessed from which rows come back and in what order.
export const ADMIN_ONLY_FIELDS: readonly string[] = ['holderEmail'];

// How many times a JSON string is decoded when looking for an object inside.
// Actions may JSON.parse a value more than once (their own parsing, then the
// database mixin), so a double-encoded query must be unwrapped here too.
const MAX_JSON_DEPTH = 5;

// What is removed from client params: keys at any depth, and names in the
// params that list fields (`sort`, `searchFields`).
type Rules = {
  dropsKey: (key: string) => boolean;
  fieldListParams: ReadonlySet<string>;
  // Cleans a plain string holding one or several field names; an empty result
  // removes the item from a list.
  cleanFieldNames: (names: string) => string;
};

function isOpaqueObject(value: any): boolean {
  return (
    Buffer.isBuffer(value) ||
    value instanceof Date ||
    ArrayBuffer.isView(value) ||
    typeof value.pipe === 'function'
  );
}

function decodeJsonObject(value: string): object | undefined {
  let current: any = value;
  for (let i = 0; i < MAX_JSON_DEPTH; i++) {
    if (typeof current !== 'string') break;
    const trimmed = current.trim();
    if (!/^[{["]/.test(trimmed)) return undefined;
    try {
      current = JSON.parse(trimmed);
    } catch (err) {
      return undefined;
    }
  }
  return current && typeof current === 'object' ? current : undefined;
}

// A JSON string is replaced only when something was removed from it, so every
// other value keeps its type and exact form. Escaped keys such as `"$raw"`
// are caught because the string is decoded, not searched.
const encodeIfChanged = (original: string, decoded: unknown, cleaned: unknown): string =>
  JSON.stringify(cleaned) === JSON.stringify(decoded) ? original : JSON.stringify(cleaned);

function cleanFieldList(value: unknown, rules: Rules): unknown {
  if (typeof value === 'string') {
    const decoded = decodeJsonObject(value);
    return decoded
      ? encodeIfChanged(value, decoded, cleanFieldList(decoded, rules))
      : rules.cleanFieldNames(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => ({ item, cleaned: cleanFieldList(item, rules) }))
      .filter(({ item, cleaned }) => cleaned !== '' || item === '')
      .map(({ cleaned }) => cleaned);
  }
  return clean(value, rules);
}

// Every object is rebuilt from its own keys, whatever its prototype, so a
// `__proto__` key in a JSON body cannot make it skip cleaning.
function clean<T>(value: T, rules: Rules): T {
  if (typeof value === 'string') {
    const decoded = decodeJsonObject(value);
    return (decoded ? encodeIfChanged(value, decoded, clean(decoded, rules)) : value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((item) => clean(item, rules)) as unknown as T;
  }

  if (value && typeof value === 'object') {
    if (isOpaqueObject(value)) return value;

    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (rules.dropsKey(key)) continue;
      const item = (value as Record<string, unknown>)[key];
      out[key] = rules.fieldListParams.has(key) ? cleanFieldList(item, rules) : clean(item, rules);
    }
    return out as T;
  }

  return value;
}

// The knex adapter runs a sort field starting with `&` through `orderByRaw`,
// so `&` is removed from every client `sort` value (also inside a JSON string
// and its `&` escape). No real field name contains `&`.
function removeRawSortMarks(sort: string): string {
  // Repeated until stable, so removing one escape cannot form another.
  let prev: string;
  let out = sort;
  do {
    prev = out;
    out = out.replace(/&|\\u0026/gi, '');
  } while (out !== prev);
  return out;
}

const RAW_SQL_RULES: Rules = {
  dropsKey: (key) => DROPPED_KEYS.has(key),
  fieldListParams: new Set(['sort']),
  cleanFieldNames: removeRawSortMarks,
};

// The database resolves `holder_email` and `HolderEmail` to the same column as
// `holderEmail` (knex snake case mappers), and a field can be reached through a
// related row (`permit.holderEmail`) or carry a sort direction (`-holderEmail`).
// So a name is compared by its letters and digits only, and any name that
// contains an administrator-only field is taken as one.
const lettersAndDigits = (name: string) => name.replace(/[^a-z0-9]/gi, '').toLowerCase();
const ADMIN_ONLY_NAMES = ADMIN_ONLY_FIELDS.map(lettersAndDigits);
const namesAdminOnlyField = (name: string) =>
  ADMIN_ONLY_NAMES.some((field) => lettersAndDigits(name).includes(field));

const ADMIN_ONLY_RULES: Rules = {
  dropsKey: namesAdminOnlyField,
  fieldListParams: new Set(['sort', 'searchFields']),
  cleanFieldNames: (names) => {
    const all = names.split(/[,\s]+/).filter(Boolean);
    const allowed = all.filter((name) => !namesAdminOnlyField(name));
    return allowed.length === all.length ? names : allowed.join(',');
  },
};

/**
 * Sanitizes request parameters coming from HTTP clients: removes `$raw` (and
 * prototype-changing keys) at any depth, also inside values sent as JSON
 * strings, including double-encoded ones (e.g. `?query={"$raw":"..."}`), and
 * raw (`&`) fields from `sort`.
 */
export function sanitizeClientParams<T>(value: T): T {
  return clean(value, RAW_SQL_RULES);
}

/**
 * Removes administrator-only fields (`ADMIN_ONLY_FIELDS`) from the params of a
 * caller who is not an administrator: as a key at any depth — a value to save,
 * a `query` or `filter` condition — and as a field name in `sort` and
 * `searchFields`, in the same forms as `sanitizeClientParams` (objects, JSON
 * strings, lists).
 */
export function omitAdminOnlyFields<T>(value: T): T {
  return clean(value, ADMIN_ONLY_RULES);
}

/**
 * moleculer-web `onBeforeCall` hook: runs after body parsing and before
 * authentication; `req.$params` is what the action receives.
 */
export function stripClientRaw(_ctx: unknown, _route: unknown, req: any) {
  if (req.$params) req.$params = sanitizeClientParams(req.$params);
}
