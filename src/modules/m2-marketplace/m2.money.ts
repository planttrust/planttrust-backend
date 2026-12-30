// Module 2 – Money helpers. All LKR arithmetic uses Prisma.Decimal; a number appears only at the
// JSON boundary (request body in, response body out).

import { Prisma } from '@prisma/client';

/** Largest accepted amount: the M4 Decimal(14, 2) limit. */
export const MAX_MONEY = 999999999999.99;

/** Converts a number, numeric string or Decimal to a Decimal. A number goes through its shortest decimal text. */
export function moneyOf(value: Prisma.Decimal.Value): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

/** (funded / goal) * 100 as a Decimal. 0 when the goal is not positive. Convert only at the API edge. */
export function fundingProgressPercent(
  funded: Prisma.Decimal.Value,
  goal: Prisma.Decimal.Value,
): Prisma.Decimal {
  const g = moneyOf(goal);
  if (g.lte(0)) return moneyOf(0);
  return moneyOf(funded).div(g).times(100);
}
