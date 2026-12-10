import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { canonicalize, canonicalStringify, hashEvent, sha256 } from './m5.hashing';

describe('canonical hashing', () => {
  it('hashes identical events consistently', () => {
    const hash = hashEvent('PROJECT_REGISTERED', 'project-1', { companyId: 'company-1' });

    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashEvent('PROJECT_REGISTERED', 'project-1', { companyId: 'company-1' })).toBe(hash);
    expect(hash).toBe(
      sha256('{"data":{"companyId":"company-1"},"refId":"project-1","type":"PROJECT_REGISTERED"}'),
    );
  });

  it('sorts keys recursively, including in objects inside arrays', () => {
    const first = { z: [{ b: 2, a: 1 }], a: { y: true, x: null } };
    const reordered = { a: { x: null, y: true }, z: [{ a: 1, b: 2 }] };

    expect(canonicalStringify(first)).toBe('{"a":{"x":null,"y":true},"z":[{"a":1,"b":2}]}');
    expect(hashEvent('PROJECT_REGISTERED', 'project-1', first)).toBe(
      hashEvent('PROJECT_REGISTERED', 'project-1', reordered),
    );
  });

  it('sorts integer-like object keys lexicographically in the JSON text', () => {
    expect(canonicalStringify({ 2: 'two', 10: 'ten' })).toBe('{"10":"ten","2":"two"}');
  });

  it('preserves the order of array items', () => {
    expect(canonicalStringify(['second', 'first'])).toBe('["second","first"]');
    expect(hashEvent('PROJECT_REGISTERED', 'project-1', ['a', 'b'])).not.toBe(
      hashEvent('PROJECT_REGISTERED', 'project-1', ['b', 'a']),
    );
  });

  it('includes the event type, reference ID, and payload in the hash', () => {
    const hash = hashEvent('PROJECT_REGISTERED', 'project-1', { fundingGoal: 100 });

    expect(hashEvent('PROJECT_REGISTERED', 'project-1', { fundingGoal: 101 })).not.toBe(hash);
    expect(hashEvent('PROJECT_REGISTERED', 'project-2', { fundingGoal: 100 })).not.toBe(hash);
    expect(hashEvent('DOCUMENT_UPLOADED', 'project-1', { fundingGoal: 100 })).not.toBe(hash);
  });

  it('converts Dates to ISO strings and preserves Decimal precision as text', () => {
    const amount = '9007199254740993.1234567890123456789';
    const registeredAt = new Date('2026-11-29T10:00:00+05:30');

    expect(canonicalize({ registeredAt, amount: new Prisma.Decimal(amount) })).toEqual({
      amount,
      registeredAt: '2026-11-29T04:30:00.000Z',
    });
    expect(canonicalStringify(new Prisma.Decimal('1.2000e-8'))).toBe('"0.000000012"');
    expect(canonicalStringify(new Prisma.Decimal('12.00'))).toBe('"12"');
    expect(canonicalStringify(12)).toBe('12');
  });

  it('supports shared objects that are not circular', () => {
    const shared = { answer: 42 };
    expect(canonicalStringify({ b: shared, a: shared })).toBe(
      '{"a":{"answer":42},"b":{"answer":42}}',
    );
  });

  it('rejects circular objects and arrays', () => {
    const object: { self?: unknown } = {};
    object.self = object;
    const array: unknown[] = [];
    array.push(array);

    expect(() => canonicalStringify(object)).toThrow(/circular/);
    expect(() => canonicalStringify(array)).toThrow(/circular/);
  });

  it.each([
    ['undefined', undefined],
    ['nested undefined', { missing: undefined }],
    ['undefined array entry', [undefined]],
    ['function', () => 1],
    ['symbol value', Symbol('value')],
    ['symbol key', { [Symbol('key')]: 1 }],
    ['bigint', 1n],
    ['NaN', NaN],
    ['infinity', Infinity],
    ['negative infinity', -Infinity],
    ['invalid Date', new Date(NaN)],
    ['non-finite Decimal', new Prisma.Decimal('NaN')],
    ['sparse array', new Array<unknown>(1)],
    ['extra array property', Object.assign([1], { extra: 2 })],
    ['Map', new Map()],
    ['hidden property', Object.defineProperty({}, 'hidden', { value: 1 })],
    ['accessor', Object.defineProperty({}, 'value', { enumerable: true, get: () => 1 })],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalStringify(value)).toThrow(TypeError);
  });

  it('matches the known SHA-256 digest for abc', () => {
    expect(sha256('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
