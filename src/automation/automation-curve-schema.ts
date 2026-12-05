import { Ajv, type AnySchema } from 'ajv';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_CURVE_BYTES = 16 * 1024 * 1024;

const bundledSchemaUrl = new URL('./automation-curve.v1.schema.json', import.meta.url);
const schemaUrl = existsSync(fileURLToPath(bundledSchemaUrl))
  ? bundledSchemaUrl
  : new URL('../../contract/automation-curve.v1.schema.json', import.meta.url);
const curveSchema = JSON.parse(readFileSync(schemaUrl, 'utf8')) as AnySchema;
const validateCurve = new Ajv({
  allErrors: false,
  strict: true,
  strictNumbers: true,
  validateSchema: true,
}).compile(curveSchema);

export function isValidCurveDocument(document: unknown): boolean {
  return validateCurve(document) === true;
}

export function encodeCurveDocument(document: unknown): Buffer {
  // The producer supplies plain JSON-shaped data. Strict validation checks the shape,
  // item limits and finite values before allocating the serialized file.
  if (!validateCurve(document)) {
    const error = validateCurve.errors?.[0];
    const detail = error === undefined
      ? 'does not match the automation curve schema'
      : `${error.instancePath || '/'} ${error.message ?? 'is invalid'} (${error.keyword}: ${JSON.stringify(error.params)})`;
    throw new TypeError(`Invalid curve document: ${detail}.`);
  }
  const json = JSON.stringify(document);
  if (json === undefined) throw new TypeError('Curve document must serialize to a JSON value.');
  const byteLength = Buffer.byteLength(json);
  if (byteLength > MAX_CURVE_BYTES) {
    throw new RangeError(`Curve document is ${byteLength} UTF-8 bytes; maximum is ${MAX_CURVE_BYTES}.`);
  }

  return Buffer.from(json, 'utf8');
}
