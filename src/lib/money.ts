/**
 * Money is always an integer number of minor units (centimes / cents). No floating-point amounts are stored,
 * and multiplications that could exceed 2^53 go through BigInt.
 */
export const CURRENCIES = ['CDF', 'USD'] as const;
export type Currency = (typeof CURRENCIES)[number];

/** round-half-up of a*b/c for non-negative integers. */
export function mulDivRound(a: number, b: number, c: number): number {
  if (c === 0) throw new RangeError('Division by zero');
  const n = BigInt(a) * BigInt(b);
  const d = BigInt(c);
  return Number((n * 2n + d) / (d * 2n));
}

export interface Amounts {
  unit?: number | null | undefined;
  pack?: number | null | undefined;
}

/** Total for "x packages + y pieces" given a per-piece and/or a per-package amount. Null when neither is known. */
export function amountFor(packages: number, pieces: number, unitsPerPackage: number, a: Amounts): number | null {
  const unit = a.unit ?? null;
  const pack = a.pack ?? null;
  if (unit === null && pack === null) return null;
  const packTotal = packages * (pack ?? (unit ?? 0) * unitsPerPackage);
  const pieceTotal = unit !== null ? pieces * unit : mulDivRound(pack ?? 0, pieces, unitsPerPackage);
  return packTotal + pieceTotal;
}
