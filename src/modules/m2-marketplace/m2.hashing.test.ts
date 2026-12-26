import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeTransitionHash,
  verifyTransitionChain,
  ZERO_HASH,
  type TransitionHashInput,
} from './m2.hashing';

const base: TransitionHashInput = {
  id: 'tr-1',
  escrowId: 'es-1',
  fromState: 'PENDING',
  toState: 'COMMITTED',
  actorId: 'user-1',
  reason: 'Investor committed funds',
  reportId: null,
  previousHash: ZERO_HASH,
  createdAt: new Date('2026-12-01T10:00:00.000Z'),
};

function chain(): (TransitionHashInput & { transitionHash: string })[] {
  const first = { ...base, transitionHash: computeTransitionHash(base) };
  const secondInput: TransitionHashInput = {
    ...base,
    id: 'tr-2',
    fromState: 'COMMITTED',
    toState: 'LOCKED',
    actorId: 'system',
    previousHash: first.transitionHash,
    createdAt: new Date('2026-12-01T10:00:00.001Z'),
  };
  return [first, { ...secondInput, transitionHash: computeTransitionHash(secondInput) }];
}

describe('escrow transition hash', () => {
  it('uses 64 zeros as the genesis hash', () => {
    expect(ZERO_HASH).toBe('0'.repeat(64));
  });

  it('is SHA-256 of previousHash + canonical JSON of the nine fields', () => {
    const canonical =
      '{"actorId":"user-1","createdAt":"2026-12-01T10:00:00.000Z","escrowId":"es-1",' +
      '"fromState":"PENDING","id":"tr-1","previousHash":"' +
      ZERO_HASH +
      '","reason":"Investor committed funds","reportId":null,"toState":"COMMITTED"}';
    const expected = createHash('sha256')
      .update(ZERO_HASH + canonical, 'utf8')
      .digest('hex');
    expect(computeTransitionHash(base)).toBe(expected);
  });

  it('is deterministic', () => {
    expect(computeTransitionHash(base)).toBe(computeTransitionHash({ ...base }));
  });

  it.each<[string, Partial<TransitionHashInput>]>([
    ['id', { id: 'x' }],
    ['escrowId', { escrowId: 'x' }],
    ['fromState', { fromState: null }],
    ['toState', { toState: 'CANCELLED' }],
    ['actorId', { actorId: 'x' }],
    ['reason', { reason: 'x' }],
    ['reportId', { reportId: 'r-1' }],
    ['previousHash', { previousHash: 'a'.repeat(64) }],
    ['createdAt', { createdAt: new Date('2026-12-01T10:00:00.001Z') }],
  ])('changes when %s changes', (_name, change) => {
    expect(computeTransitionHash({ ...base, ...change })).not.toBe(computeTransitionHash(base));
  });

  it('rejects an undefined reportId instead of hashing it silently', () => {
    expect(() =>
      computeTransitionHash({ ...base, reportId: undefined as unknown as null }),
    ).toThrow();
  });
});

describe('verifyTransitionChain', () => {
  it('accepts a valid chain and an empty one', () => {
    expect(verifyTransitionChain(chain())).toEqual({ valid: true });
    expect(verifyTransitionChain([])).toEqual({ valid: true });
  });

  it('rejects a first row that does not start with ZERO_HASH', () => {
    const rows = chain();
    const first = { ...rows[0], previousHash: 'a'.repeat(64) };
    first.transitionHash = computeTransitionHash(first);
    expect(verifyTransitionChain([first])).toEqual({ valid: false, brokenAt: 'tr-1' });
  });

  it('detects a changed row', () => {
    const rows = chain();
    rows[0] = { ...rows[0], reason: 'tampered' };
    expect(verifyTransitionChain(rows)).toEqual({ valid: false, brokenAt: 'tr-1' });
  });

  it('detects reordered rows and a missing row', () => {
    const rows = chain();
    expect(verifyTransitionChain([rows[1], rows[0]])).toEqual({ valid: false, brokenAt: 'tr-2' });
    expect(verifyTransitionChain([rows[1]])).toEqual({ valid: false, brokenAt: 'tr-2' });
  });
});
