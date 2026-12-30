import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { fundingProgressPercent, MAX_MONEY, moneyOf } from './m2.money';

describe('moneyOf', () => {
  it('adds cents exactly where numbers drift', () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(moneyOf(0.1).plus(moneyOf(0.2)).equals(moneyOf(0.3))).toBe(true);
    expect(moneyOf(0.3).minus(0.1).toFixed(2)).toBe('0.20');
  });

  it('accepts strings and Decimals and keeps the maximum exact', () => {
    expect(moneyOf('12.50').toFixed(2)).toBe('12.50');
    expect(moneyOf(new Prisma.Decimal('1.10')).toFixed(2)).toBe('1.10');
    expect(moneyOf(MAX_MONEY).toFixed(2)).toBe('999999999999.99');
    expect(moneyOf(MAX_MONEY).minus('0.01').toFixed(2)).toBe('999999999999.98');
  });

  it('counts decimal places from the shortest decimal text', () => {
    expect(moneyOf(10.12).decimalPlaces()).toBe(2);
    expect(moneyOf(10.123).decimalPlaces()).toBe(3);
    expect(moneyOf(1.005).decimalPlaces()).toBe(3);
    expect(moneyOf(1e-7).decimalPlaces()).toBe(7);
  });
});

describe('fundingProgressPercent', () => {
  it('is exact for cent amounts and converts only at the edge', () => {
    expect(fundingProgressPercent('0.30', '0.30').toNumber()).toBe(100);
    expect(fundingProgressPercent('0.10', '0.30').toDecimalPlaces(4).toNumber()).toBe(33.3333);
    expect(fundingProgressPercent('250000.00', '1000000.00').toNumber()).toBe(25);
  });

  it('is 0 when the goal is not positive', () => {
    expect(fundingProgressPercent('10', 0).toNumber()).toBe(0);
  });
});
