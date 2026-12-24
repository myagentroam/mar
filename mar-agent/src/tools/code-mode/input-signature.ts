/** Render API documentation only. Never use signatures for validation or direct tool calls. */
type Schema = Record<string, unknown>;

function record(value: unknown): value is Schema {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function range(min: unknown, max: unknown): string {
  if (typeof min === 'number') return typeof max === 'number' ? `${min}..${max}` : `>=${min}`;
  return typeof max === 'number' ? `<=${max}` : '';
}

function objectType(schema: Schema): string | undefined {
  const { properties = {}, required = [], additionalProperties, ...rest } = schema;
  if (
    !record(properties) ||
    !Array.isArray(required) ||
    Object.keys(rest).length ||
    required.some((key) => typeof key !== 'string' || !Object.hasOwn(properties, key))
  )
    return;
  const mandatory = new Set(required);
  const fields = Object.entries(properties).map(([key, value]) => {
    const name = /^[a-zA-Z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
    return `${name}${mandatory.has(key) ? '' : '?'}: ${inputSignature(value)}`;
  });
  if (additionalProperties !== false) {
    const extra = record(additionalProperties) ? inputSignature(additionalProperties) : 'unknown';
    if (!fields.length) return `Record<string, ${extra}>`;
    fields.push(`[additional keys]: ${extra}`);
  }
  return `{${fields.join(', ')}}`;
}

function typeSignature(schema: Schema): string | undefined {
  const { type, ...options } = schema;
  if (type === 'object') return objectType(options);
  if (type === 'array') {
    const { items, minItems, maxItems, ...rest } = options;
    if (Object.keys(rest).length || Array.isArray(items)) return;
    const size = range(minItems, maxItems);
    return `Array<${inputSignature(items ?? true)}>${size ? ` ${size} items` : ''}`;
  }
  if (type === 'string') {
    const { format, minLength, maxLength, pattern, ...rest } = options;
    if (Object.keys(rest).length) return;
    const length = range(minLength, maxLength);
    return `string${format ? `(${format})` : ''}${length ? ` len ${length}` : ''}${pattern !== undefined ? ` pattern ${JSON.stringify(pattern)}` : ''}`;
  }
  if (type === 'number' || type === 'integer') {
    const { minimum, maximum, exclusiveMinimum, exclusiveMaximum, ...rest } = options;
    // Older dialects use boolean exclusive bounds; keep their original constraints together.
    if (
      Object.keys(rest).length ||
      typeof exclusiveMinimum === 'boolean' ||
      typeof exclusiveMaximum === 'boolean'
    )
      return;
    return [
      type === 'integer' ? 'int' : type,
      range(minimum, maximum),
      exclusiveMinimum !== undefined && `>${exclusiveMinimum}`,
      exclusiveMaximum !== undefined && `<${exclusiveMaximum}`
    ]
      .filter(Boolean)
      .join(' ');
  }
  if (!Object.keys(options).length) {
    if (type === 'boolean' || type === 'null') return type;
    if (type === undefined) return 'unknown';
  }
  return undefined;
}

function matchesLiteral(type: unknown, value: unknown): boolean {
  if (type === undefined) return true;
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return record(value);
  return typeof value === type;
}

function shape(schema: Schema): string | undefined {
  const keys = Object.keys(schema);
  if (keys.length === 1) {
    for (const key of ['anyOf', 'oneOf']) {
      const branches = schema[key];
      if (Array.isArray(branches) && branches.length) {
        // Enum literals also use |. Keep exclusive branch boundaries explicit even when they overlap.
        const alternatives = branches.map(inputSignature);
        return key === 'oneOf'
          ? `exactly one of [${alternatives.join(', ')}]`
          : `(${alternatives.join(' | ')})`;
      }
    }
  }
  const { type, ...constraints } = schema;
  if (Object.keys(constraints).length === 1) {
    if (Object.hasOwn(constraints, 'const') && matchesLiteral(type, constraints.const))
      return JSON.stringify(constraints.const);
    const values = constraints.enum;
    if (
      Array.isArray(values) &&
      values.length &&
      values.every((value) => matchesLiteral(type, value))
    )
      return values.map((value) => JSON.stringify(value)).join('|');
  }
  return typeSignature(schema);
}

/** Unknown constraints stay attached to the smallest intact schema, never silently discarded. */
export function inputSignature(value: unknown): string {
  if (value === true) return 'unknown';
  if (record(value)) {
    const { description, default: fallback, $schema, ...schema } = value;
    // An unfamiliar dialect may assign different meanings even to familiar keywords.
    const type =
      $schema === undefined ||
      (typeof $schema === 'string' &&
        /^https?:\/\/json-schema\.org\/draft(?:-0[467]|\/(?:2019-09|2020-12))\/schema#?$/.test(
          $schema
        ))
        ? shape(schema)
        : undefined;
    if (type)
      return [
        type,
        fallback !== undefined && `default ${JSON.stringify(fallback)}`,
        typeof description === 'string' &&
          description &&
          `/* ${description.replaceAll('*/', '*\\/')} */`
      ]
        .filter(Boolean)
        .join(' ');
  }
  return `JSON Schema: ${JSON.stringify(value)}`;
}
