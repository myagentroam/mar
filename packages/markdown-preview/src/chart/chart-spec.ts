type JsonObject = Record<string, unknown>;

export function chartObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const forbiddenKeys = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'usermeta',
  'href',
  'url',
  'expr',
  'calculate',
  'labelExpr',
  'signal',
  'on',
  'clear',
  'toggle',
  'translate',
  'zoom',
  'sequence',
  'graticule',
  'sphere',
  'impute',
  'density',
  'loess',
  'regression',
  'sample',
  'lookup',
  'flatten',
  'repeat',
  'facet',
  'pivot',
  'fold',
  'cross',
  'extent',
  'timeUnitBandPosition',
  'config',
  'autosize',
  'padding',
  'projection'
]);

const controlFields = {
  range: new Set(['input', 'name', 'min', 'max', 'step']),
  select: new Set(['input', 'name', 'options', 'labels']),
  checkbox: new Set(['input', 'name'])
};

function safeBinding(value: unknown): boolean {
  if (value === 'legend' || value === 'scales') return true;
  if (!chartObject(value)) return false;
  const { input, name, min, max, step, options, labels } = value;
  if (input !== 'range' && input !== 'select' && input !== 'checkbox') return false;
  if (!Object.keys(value).every((key) => controlFields[input].has(key))) return false;
  if (name !== undefined && (typeof name !== 'string' || name.length > 100)) return false;
  if (input === 'range') {
    return (
      typeof min === 'number' &&
      typeof max === 'number' &&
      min < max &&
      (step === undefined || (typeof step === 'number' && step > 0 && step <= max - min))
    );
  }
  if (input === 'select') {
    return (
      Array.isArray(options) &&
      options.length > 0 &&
      options.length <= 40 &&
      options.every((option: unknown) => ['string', 'number', 'boolean'].includes(typeof option)) &&
      (labels === undefined ||
        (Array.isArray(labels) &&
          labels.length === options.length &&
          labels.every((label: unknown) => typeof label === 'string' && label.length <= 100)))
    );
  }
  return true;
}

// Common declarative filter predicates can refer to bound parameters, but cannot call functions
// or traverse arbitrary properties. The Vega parser checks the remaining expression grammar.
const predicateToken =
  /\s+|datum(?:\.[a-zA-Z_$][\w$]*|\[(?:"[^"\\\r\n]*"|'[^'\\\r\n]*')\])|[a-zA-Z_$][\w$]*|[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|"[^"\\\r\n]*"|'[^'\\\r\n]*'|===?|!==?|>=?|<=?|&&|\|\||[!()]/uy;

function simplePredicate(source: string): boolean {
  if (source.length > 256 || /[\w$]\s*\(/u.test(source)) return false;
  predicateToken.lastIndex = 0;
  let cursor = 0;
  while (predicateToken.exec(source)) cursor = predicateToken.lastIndex;
  return cursor === source.length;
}

function safePredicate(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return simplePredicate(value);
  if (!chartObject(value)) return false;
  if ('not' in value) return safePredicate(value.not, depth + 1);
  for (const key of ['and', 'or']) {
    if (key in value) {
      const predicates = value[key];
      return (
        Array.isArray(predicates) &&
        predicates.length <= 16 &&
        predicates.every((entry: unknown) => safePredicate(entry, depth + 1))
      );
    }
  }
  return typeof value.param === 'string' || typeof value.field === 'string';
}

function viewOutlineOnly(config: unknown): boolean {
  return (
    chartObject(config) &&
    Object.keys(config).length === 1 &&
    chartObject(config.view) &&
    Object.keys(config.view).length === 1 &&
    (config.view.stroke === null || typeof config.view.stroke === 'string')
  );
}

/** Admit a bounded inline-data subset, not arbitrary Vega programs or embedding options. */
export function parseChartSpec(source: string): JsonObject {
  if (source.length > 64_000) throw new Error('Chart source is too large');
  const spec: unknown = JSON.parse(source);
  if (!chartObject(spec)) throw new Error('Chart needs a JSON object');
  // The frame owns theme defaults. Ignore the standard view outline hint before validation;
  // other config can change how data is interpreted and must not be silently discarded.
  if (viewOutlineOnly(spec.config)) delete spec.config;
  let nodes = 0;
  let rows = 0;
  let views = 0;

  function visit(value: unknown, depth: number, inData = false): void {
    if (++nodes > 8_000 || depth > 24) throw new Error('Chart is too complex');
    if (Array.isArray(value)) {
      if (value.length > 2_000) throw new Error('Chart array is too large');
      for (const entry of value) visit(entry, depth + 1, inData);
      return;
    }
    if (!chartObject(value)) {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number');
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error('Unsafe chart key');
      }
      if (!inData) {
        if (forbiddenKeys.has(key)) throw new Error('Unsupported chart key');
        if (key === 'data') {
          if (!chartObject(item)) throw new Error('Chart needs inline data');
          if (Object.keys(item).some((name) => name !== 'values' && name !== 'name')) {
            throw new Error('Chart needs inline data');
          }
          if (item.values !== undefined) checkRows(item.values);
        }
        if (key === 'datasets') {
          if (!chartObject(item)) throw new Error('Invalid named dataset');
          for (const dataset of Object.values(item)) checkRows(dataset);
        }
        if (key === 'bind' && !safeBinding(item)) {
          throw new Error('Unsupported chart binding');
        }
        if ((key === 'filter' || key === 'test') && !safePredicate(item)) {
          throw new Error('Unsupported chart predicate');
        }
        if (key === 'mark') {
          if (++views > 12 || (chartObject(item) ? item.type : item) === 'image') {
            throw new Error('Unsupported chart mark');
          }
        }
        if (key === 'width' || key === 'height' || key === 'size' || key === 'step') {
          if (typeof item === 'number' && (item < 0 || item > 1_200)) {
            throw new Error('Chart dimension exceeds its limit');
          }
        }
      }
      // Fields in inline records are data, not spec directives. Do not interpret them as keywords.
      visit(item, depth + 1, inData || key === 'datasets' || key === 'values');
    }
  }

  function checkRows(value: unknown): void {
    if (!Array.isArray(value) || !value.every(chartObject) || (rows += value.length) > 2_000) {
      throw new Error('Chart needs bounded inline records');
    }
  }

  visit(spec, 0);
  if (views === 0 || rows === 0) throw new Error('Chart needs a mark and inline data');
  return spec;
}
