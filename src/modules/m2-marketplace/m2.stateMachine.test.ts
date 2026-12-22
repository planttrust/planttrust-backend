import type { EscrowState } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { HttpError } from '../../shared/errors';
import {
  ALLOWED_TRANSITIONS,
  assertTransition,
  canTransition,
  isFinalState,
} from './m2.stateMachine';

const STATES: EscrowState[] = ['PENDING', 'COMMITTED', 'LOCKED', 'RELEASED', 'CANCELLED'];

const ALLOWED = new Set([
  'PENDING>COMMITTED',
  'PENDING>CANCELLED',
  'COMMITTED>LOCKED',
  'COMMITTED>CANCELLED',
  'LOCKED>RELEASED',
  'LOCKED>CANCELLED',
]);

describe('escrow state machine', () => {
  describe.each(STATES.flatMap((from) => STATES.map((to) => [from, to] as const)))(
    '%s -> %s',
    (from, to) => {
      const allowed = ALLOWED.has(`${from}>${to}`);

      it(allowed ? 'is allowed' : 'is rejected with 409', () => {
        expect(canTransition(from, to)).toBe(allowed);
        if (allowed) {
          expect(() => assertTransition(from, to)).not.toThrow();
        } else {
          try {
            assertTransition(from, to);
            expect.unreachable('should have thrown');
          } catch (err) {
            expect(err).toBeInstanceOf(HttpError);
            expect((err as HttpError).status).toBe(409);
          }
        }
      });
    },
  );

  it('covers exactly 25 pairs and 6 allowed moves', () => {
    expect(STATES.length ** 2).toBe(25);
    expect(Object.values(ALLOWED_TRANSITIONS).flat()).toHaveLength(ALLOWED.size);
  });

  it('treats RELEASED and CANCELLED as final only', () => {
    expect(STATES.filter(isFinalState)).toEqual(['RELEASED', 'CANCELLED']);
  });
});
