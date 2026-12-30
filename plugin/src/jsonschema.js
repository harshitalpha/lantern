'use strict';
// A small JSON Schema subset validator (no dependencies): type, required,
// properties, items, enum, minItems, maxItems, minLength, minimum. Returns a
// list of readable errors, each naming the path that is wrong.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
const isType = (v, t) => (t === 'number' ? typeof v === 'number' : t === 'integer' ? Number.isInteger(v) : typeOf(v) === t);

function validate(value, schema, at = 'data', errors = []) {
  if (!schema) return errors;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => isType(value, t))) {
      errors.push(`${at}: must be ${types.join(' or ')}, got ${typeOf(value)}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string' && schema.minLength && value.trim().length < schema.minLength) errors.push(`${at}: must not be empty`);
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: must be at least ${schema.minimum}`);
  if (Array.isArray(value)) {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${at}: needs at least ${schema.minItems} item${schema.minItems > 1 ? 's' : ''}`);
    if (schema.maxItems && value.length > schema.maxItems) errors.push(`${at}: allows at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((v, i) => validate(v, schema.items, `${at}[${i}]`, errors));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required || []) if (value[k] === undefined || value[k] === null) errors.push(`${at}.${k}: is required`);
    for (const [k, sub] of Object.entries(schema.properties || {})) if (value[k] !== undefined && value[k] !== null) validate(value[k], sub, `${at}.${k}`, errors);
  }
  return errors;
}

module.exports = { validate };
