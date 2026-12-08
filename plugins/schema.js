/* A deliberately small JSON-Schema subset for plugin inputs and outputs: type, properties, required, enum, min/max, pattern,
   items, additionalProperties:false. validate() returns a cleaned copy (defaults applied) and never throws on bad input;
   project() copies only the fields an output schema declares, so a plugin cannot hand the model or browser anything it did not declare. */
const typeOf = v => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;

export function validate(schema, value, path = 'input') {
  const errors = [];
  const walk = (s, v, p) => {
    if (v === undefined) return undefined;
    const t = typeOf(v);
    const wanted = s.type === 'number' ? ['number', 'integer'] : [s.type];
    if (s.type && !wanted.includes(t)) { errors.push(`${p} must be ${s.type}`); return v; }
    if (s.enum && !s.enum.includes(v)) errors.push(`${p} must be one of: ${s.enum.join(', ')}`);
    if (t === 'string') {
      if (s.minLength != null && v.length < s.minLength) errors.push(`${p} is too short`);
      if (s.maxLength != null && v.length > s.maxLength) errors.push(`${p} is too long (max ${s.maxLength})`);
      if (s.pattern && !new RegExp(s.pattern).test(v)) errors.push(`${p} has an invalid format`);
      if (/\u0000/.test(v)) errors.push(`${p} contains a null character`);
    }
    if (t === 'integer' || t === 'number') {
      if (s.minimum != null && v < s.minimum) errors.push(`${p} must be at least ${s.minimum}`);
      if (s.maximum != null && v > s.maximum) errors.push(`${p} must be at most ${s.maximum}`);
    }
    if (t === 'array') {
      if (s.maxItems != null && v.length > s.maxItems) errors.push(`${p} has too many items (max ${s.maxItems})`);
      return s.items ? v.map((x, i) => walk(s.items, x, `${p}[${i}]`)) : v;
    }
    if (t === 'object' && s.properties) {
      const out = {};
      for (const key of s.required || []) if (v[key] === undefined) errors.push(`${p}.${key} is required`);
      for (const [key, sub] of Object.entries(s.properties)) {
        const got = walk(sub, v[key], `${p}.${key}`);
        if (got !== undefined) out[key] = got; else if (sub.default !== undefined) out[key] = sub.default;
      }
      if (s.additionalProperties === false) for (const key of Object.keys(v)) if (!(key in s.properties)) errors.push(`${p}.${key} is not allowed`);
      return out;
    }
    return v;
  };
  const clean = walk(schema || { type: 'object', properties: {} }, value ?? {}, path);
  return { ok: errors.length === 0, errors, value: clean };
}

export function project(schema, value) {
  if (!schema || value === undefined || value === null) return value;
  if (schema.type === 'array') return Array.isArray(value) ? value.map(x => project(schema.items, x)) : [];
  if (schema.type === 'object' && schema.properties) {
    const out = {};
    for (const key of Object.keys(schema.properties)) if (value[key] !== undefined) out[key] = project(schema.properties[key], value[key]);
    return out;
  }
  return value;
}
