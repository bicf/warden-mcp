// src/codemode/schemaToTs.ts
//
// Converts the JSON Schema of an MCP tool into a TypeScript type string, so
// Code Mode can show the model a typed API instead of a list of tools.

type JsonSchema = Record<string, unknown>;

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyKey(key: string): string {
  return IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

function literal(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined';
}

function union(parts: string[]): string {
  const unique = [...new Set(parts)];
  if (unique.includes('unknown')) return 'unknown';
  return unique.length === 0 ? 'never' : unique.join(' | ');
}

/** Wrap union types so `T[]` keeps the right precedence. */
function arrayOf(type: string): string {
  return /[|&]/.test(type) ? `Array<${type}>` : `${type}[]`;
}

function docLines(schema: JsonSchema): string[] {
  const lines: string[] = [];
  if (typeof schema.description === 'string' && schema.description.trim()) {
    lines.push(...schema.description.trim().split('\n'));
  }
  const bounds: string[] = [];
  for (const [key, label] of [
    ['minimum', 'min'],
    ['maximum', 'max'],
    ['minLength', 'minLength'],
    ['maxLength', 'maxLength'],
    ['minItems', 'minItems'],
    ['maxItems', 'maxItems'],
  ] as const) {
    if (typeof schema[key] === 'number') bounds.push(`${label} ${schema[key]}`);
  }
  if (bounds.length > 0) lines.push(`Constraints: ${bounds.join(', ')}.`);
  if (schema.default !== undefined) {
    lines.push(`@default ${literal(schema.default)}`);
  }
  return lines;
}

function jsDoc(lines: string[], indent: string): string {
  if (lines.length === 0) return '';
  const safe = lines.map((l) => l.replaceAll('*/', '*\\/'));
  if (safe.length === 1) return `${indent}/** ${safe[0]} */\n`;
  return `${indent}/**\n${safe.map((l) => `${indent} * ${l}`).join('\n')}\n${indent} */\n`;
}

function primitive(type: string): string {
  switch (type) {
    case 'string':
      return 'string';
    case 'number':
    case 'integer':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array':
      return 'unknown[]';
    case 'object':
      return 'Record<string, unknown>';
    default:
      return 'unknown';
  }
}

function objectType(schema: JsonSchema, depth: number): string {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === 'string')
      : [],
  );
  const keys = Object.keys(properties);
  const additional = schema.additionalProperties;
  if (keys.length === 0) {
    if (isRecord(additional)) {
      return `Record<string, ${schemaToTs(additional, depth)}>`;
    }
    return additional === false
      ? 'Record<string, never>'
      : 'Record<string, unknown>';
  }
  const indent = '  '.repeat(depth + 1);
  const closeIndent = '  '.repeat(depth);
  let body = '';
  for (const key of keys) {
    const prop = properties[key];
    const propSchema = isRecord(prop) ? prop : {};
    const optional = required.has(key) ? '' : '?';
    body += jsDoc(docLines(propSchema), indent);
    body += `${indent}${propertyKey(key)}${optional}: ${schemaToTs(propSchema, depth + 1)};\n`;
  }
  if (isRecord(additional)) {
    body += `${indent}[key: string]: ${schemaToTs(additional, depth + 1)};\n`;
  }
  return `{\n${body}${closeIndent}}`;
}

export function schemaToTs(schema: unknown, depth = 0): string {
  if (schema === true || !isRecord(schema)) return 'unknown';
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return union(schema.enum.map(literal));

  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (variants) return union(variants.map((v) => schemaToTs(v, depth)));
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return schema.allOf.map((v) => schemaToTs(v, depth)).join(' & ');
  }

  if (Array.isArray(schema.type)) {
    return union(
      schema.type.map((t) =>
        schemaToTs({ ...schema, type: t as unknown }, depth),
      ),
    );
  }

  switch (schema.type) {
    case 'object':
      return objectType(schema, depth);
    case 'array': {
      if (Array.isArray(schema.prefixItems)) {
        return `[${schema.prefixItems.map((v) => schemaToTs(v, depth)).join(', ')}]`;
      }
      return arrayOf(schemaToTs(schema.items, depth));
    }
    case undefined:
      if (isRecord(schema.properties)) return objectType(schema, depth);
      return 'unknown';
    default:
      return primitive(String(schema.type));
  }
}

export interface ApiFunctionSpec {
  /** Method name on the sandbox global, e.g. `search_items`. */
  name: string;
  title?: string;
  description?: string;
  inputJsonSchema?: unknown;
  outputJsonSchema?: unknown;
  readOnly: boolean;
  destructive: boolean;
}

function hasInputProperties(schema: unknown): boolean {
  return (
    isRecord(schema) &&
    isRecord(schema.properties) &&
    Object.keys(schema.properties).length > 0
  );
}

function hasRequiredInput(schema: unknown): boolean {
  return (
    isRecord(schema) &&
    Array.isArray(schema.required) &&
    schema.required.length > 0
  );
}

/** One `name(input): Promise<Output>;` member with its JSDoc. */
export function functionDeclaration(fn: ApiFunctionSpec, depth = 1): string {
  const indent = '  '.repeat(depth);
  const lines: string[] = [];
  if (fn.title) lines.push(fn.title);
  if (fn.description) lines.push(...fn.description.split('\n'));
  if (fn.destructive) lines.push('Destructive: deletes or overwrites data.');
  else if (!fn.readOnly) lines.push('Mutating: changes vault data.');
  const params = hasInputProperties(fn.inputJsonSchema)
    ? `input${hasRequiredInput(fn.inputJsonSchema) ? '' : '?'}: ${schemaToTs(fn.inputJsonSchema, depth)}`
    : '';
  const output = fn.outputJsonSchema
    ? schemaToTs(fn.outputJsonSchema, depth)
    : 'any';
  return `${jsDoc(lines, indent)}${indent}${fn.name}(${params}): Promise<${output}>;`;
}

/** The full `declare const <global>: { ... }` block. */
export function apiDeclaration(
  globalName: string,
  functions: ApiFunctionSpec[],
): string {
  const members = functions.map((fn) => functionDeclaration(fn)).join('\n\n');
  return `declare const ${globalName}: {\n${members}\n};`;
}
