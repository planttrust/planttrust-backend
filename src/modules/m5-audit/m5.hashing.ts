import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { AnchorType } from './m5.service';

type CanonicalValue =
  null | boolean | number | string | CanonicalValue[] | { [key: string]: CanonicalValue };

function readDataProperty(object: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(object, key);
  if (!property?.enumerable || !Object.hasOwn(property, 'value')) {
    throw new TypeError('Expected an enumerable data property for ' + JSON.stringify(key));
  }
  return property.value;
}

function normalize(value: unknown, ancestors: Set<object>): CanonicalValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Cannot hash a non-finite number');
    return value === 0 ? 0 : value;
  }

  if (typeof value !== 'object') {
    throw new TypeError('Unsupported value type for hashing: ' + typeof value);
  }

  if (value instanceof Date) {
    if (!Number.isFinite(Date.prototype.getTime.call(value))) {
      throw new TypeError('Cannot hash an invalid Date');
    }
    if (Reflect.ownKeys(value).length !== 0) {
      throw new TypeError('Cannot hash a Date with extra properties');
    }
    return Date.prototype.toISOString.call(value);
  }

  if (value instanceof Prisma.Decimal) {
    if (!value.isFinite()) throw new TypeError('Cannot hash a non-finite Decimal');
    return value.toFixed();
  }

  if (ancestors.has(value)) throw new TypeError('Cannot hash a circular reference');
  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      // The only own keys should be the indices and the built-in length property.
      if (Reflect.ownKeys(value).length !== value.length + 1) {
        throw new TypeError('Cannot hash a sparse array or an array with extra properties');
      }
      return Array.from({ length: value.length }, (_, index) =>
        normalize(readDataProperty(value, String(index)), ancestors),
      );
    }

    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError('Only plain objects are supported for hashing');
    }
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new TypeError('Cannot hash an object with symbol keys');
    }

    return Object.fromEntries(
      Object.getOwnPropertyNames(value)
        .sort()
        .map((key) => [key, normalize(readDataProperty(value, key), ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalize(value: unknown): CanonicalValue {
  return normalize(value, new Set());
}

function stringifyCanonical(value: CanonicalValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);

  if (Array.isArray(value)) return '[' + value.map(stringifyCanonical).join(',') + ']';

  // JSON.stringify on an object would reorder integer-like keys numerically.
  const properties = Object.keys(value)
    .sort()
    .map((key) => JSON.stringify(key) + ':' + stringifyCanonical(value[key]));
  return '{' + properties.join(',') + '}';
}

export function canonicalStringify(value: unknown): string {
  return stringifyCanonical(canonicalize(value));
}

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function hashEvent(type: AnchorType | 'GENESIS', refId: string, data: unknown): string {
  return sha256(canonicalStringify({ type, refId, data }));
}
