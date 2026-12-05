/**
 * A small JSON Schema (draft 2020-12) validator: just the keywords the Task
 * Card spec uses, so Benchstick keeps zero runtime dependencies.
 *
 * Any keyword outside SUPPORTED_KEYWORDS is an error (`unsupportedKeywords`),
 * not silently ignored: a schema change that needs a new keyword fails the
 * tests instead of validating less than it says. Other tools are free to
 * validate cards with any full JSON Schema validator.
 *
 * Offline and pure: no I/O.
 */

export type Schema = boolean | { [k: string]: unknown };

export interface ValidationError {
  /** JSON Pointer into the instance, "" for the root. */
  path: string;
  message: string;
}

export const SUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  '$schema', '$id', '$ref', '$defs', 'title', 'description',
  'type', 'enum', 'const',
  'properties', 'patternProperties', 'additionalProperties', 'required',
  'items', 'minItems', 'maxItems', 'uniqueItems',
  'minimum', 'maximum',
  'minLength', 'maxLength', 'pattern', 'format',
  'allOf', 'anyOf', 'if', 'then', 'else',
]);

/** Keyword whose value is a map of name -> subschema. */
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs']);
/** Keyword whose value is one subschema. */
const SCHEMA_ONE = new Set(['items', 'additionalProperties', 'if', 'then', 'else']);
/** Keyword whose value is a list of subschemas. */
const SCHEMA_LIST = new Set(['allOf', 'anyOf']);

/** Every keyword used anywhere in `schema` that this validator does not implement. */
export function unsupportedKeywords(schema: Schema, at = '#'): string[] {
  if (typeof schema === 'boolean') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(schema)) {
    if (!SUPPORTED_KEYWORDS.has(k)) out.push(`${at}/${k}`);
    if (SCHEMA_MAPS.has(k) && v && typeof v === 'object') {
      for (const [name, sub] of Object.entries(v as Record<string, Schema>)) out.push(...unsupportedKeywords(sub, `${at}/${k}/${name}`));
    } else if (SCHEMA_ONE.has(k)) {
      out.push(...unsupportedKeywords(v as Schema, `${at}/${k}`));
    } else if (SCHEMA_LIST.has(k) && Array.isArray(v)) {
      v.forEach((sub, i) => out.push(...unsupportedKeywords(sub as Schema, `${at}/${k}/${i}`)));
    }
  }
  return out;
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function typeMatches(want: string, v: unknown): boolean {
  const t = typeOf(v);
  if (want === 'number') return t === 'number' || t === 'integer';
  return t === want;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** RFC 3339 date-time (what JSON Schema's "date-time" format means). */
const DATE_TIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

function pointerEscape(s: string): string {
  return s.replace(/~/g, '~0').replace(/\//g, '~1');
}

function resolveRef(root: Schema, ref: string): Schema {
  if (!ref.startsWith('#')) throw new Error(`Only local $ref is supported, got "${ref}".`);
  let node: unknown = root;
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    node = node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined;
  }
  if (node === undefined) throw new Error(`Unresolvable $ref "${ref}".`);
  return node as Schema;
}

/** Validate `instance` against `schema`. Returns [] when valid. */
export function validate(schema: Schema, instance: unknown): ValidationError[] {
  const bad = unsupportedKeywords(schema);
  if (bad.length) throw new Error(`Schema uses keywords this validator does not implement: ${bad.join(', ')}`);
  const errors: ValidationError[] = [];
  check(schema, schema, instance, '', errors);
  return errors;
}

function check(root: Schema, schema: Schema, v: unknown, path: string, errors: ValidationError[]): void {
  if (schema === true) return;
  if (schema === false) {
    errors.push({ path, message: 'is not allowed here' });
    return;
  }
  const s = schema;
  const err = (message: string, at = path): void => {
    errors.push({ path: at, message });
  };

  if (typeof s.$ref === 'string') check(root, resolveRef(root, s.$ref), v, path, errors);

  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => typeMatches(t, v))) {
      err(`must be ${types.join(' or ')}, got ${typeOf(v)}`);
      return; // further keywords would only add noise
    }
  }
  if (s.const !== undefined && !deepEqual(s.const, v)) err(`must be ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, v))) {
    err(`must be one of ${s.enum.map((e) => JSON.stringify(e)).join(', ')}`);
  }

  if (typeof v === 'number') {
    if (typeof s.minimum === 'number' && v < s.minimum) err(`must be >= ${s.minimum}`);
    if (typeof s.maximum === 'number' && v > s.maximum) err(`must be <= ${s.maximum}`);
  }
  if (typeof v === 'string') {
    const len = [...v].length;
    if (typeof s.minLength === 'number' && len < s.minLength) err(`must have at least ${s.minLength} characters`);
    if (typeof s.maxLength === 'number' && len > s.maxLength) err(`must have at most ${s.maxLength} characters`);
    if (typeof s.pattern === 'string' && !new RegExp(s.pattern, 'u').test(v)) err(`must match ${s.pattern}`);
    if (s.format === 'date-time' && !DATE_TIME.test(v)) err('must be an RFC 3339 date-time');
  }

  if (Array.isArray(v)) {
    if (typeof s.minItems === 'number' && v.length < s.minItems) err(`must have at least ${s.minItems} items`);
    if (typeof s.maxItems === 'number' && v.length > s.maxItems) err(`must have at most ${s.maxItems} items`);
    if (s.uniqueItems === true) {
      for (let i = 0; i < v.length; i++) {
        for (let j = 0; j < i; j++) {
          if (deepEqual(v[i], v[j])) {
            err(`items ${j} and ${i} are equal`);
            i = v.length;
            break;
          }
        }
      }
    }
    if (s.items !== undefined) v.forEach((item, i) => check(root, s.items as Schema, item, `${path}/${i}`, errors));
  }

  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    if (Array.isArray(s.required)) {
      for (const k of s.required as string[]) if (!(k in obj)) err(`is missing required property "${k}"`);
    }
    const props = (s.properties ?? {}) as Record<string, Schema>;
    const patterns = Object.entries((s.patternProperties ?? {}) as Record<string, Schema>).map(
      ([p, sub]) => [new RegExp(p, 'u'), sub] as const,
    );
    for (const [k, val] of Object.entries(obj)) {
      const at = `${path}/${pointerEscape(k)}`;
      let known = false;
      if (k in props) {
        known = true;
        check(root, props[k]!, val, at, errors);
      }
      for (const [re, sub] of patterns) {
        if (re.test(k)) {
          known = true;
          check(root, sub, val, at, errors);
        }
      }
      if (!known && s.additionalProperties !== undefined) {
        if (s.additionalProperties === false) err(`has unknown property "${k}"`, at);
        else check(root, s.additionalProperties as Schema, val, at, errors);
      }
    }
  }

  if (Array.isArray(s.allOf)) for (const sub of s.allOf as Schema[]) check(root, sub, v, path, errors);
  if (Array.isArray(s.anyOf)) {
    const ok = (s.anyOf as Schema[]).some((sub) => {
      const e: ValidationError[] = [];
      check(root, sub, v, path, e);
      return e.length === 0;
    });
    if (!ok) err('does not match any allowed form');
  }
  if (s.if !== undefined) {
    const e: ValidationError[] = [];
    check(root, s.if as Schema, v, path, e);
    if (e.length === 0) {
      if (s.then !== undefined) check(root, s.then as Schema, v, path, errors);
    } else if (s.else !== undefined) {
      check(root, s.else as Schema, v, path, errors);
    }
  }
}
