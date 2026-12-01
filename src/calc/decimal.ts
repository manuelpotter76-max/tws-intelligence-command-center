/**
 * Exact rational arithmetic on BigInt (no floating point anywhere).
 * Inputs are decimal strings like "12000", "0.35", "-5.25". Results stay exact
 * until they are explicitly rounded for display with a documented mode.
 * 7C tool contract: "Integer cents or decimal arithmetic for money, documented
 * rounding; no floating-point currency guarantees."
 */
export class Dec {
  readonly num: bigint;
  readonly den: bigint;

  private constructor(num: bigint, den: bigint) {
    this.num = num;
    this.den = den;
  }

  static of(n: bigint, d: bigint = 1n): Dec {
    if (d === 0n) throw new Error("zero denominator");
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n < 0n ? -n : n, d);
    return new Dec(n / g, d / g);
  }

  /** Parses a plain decimal string. Rejects exponents, NaN, Infinity, blanks. */
  static parse(s: string): Dec {
    const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(s.trim());
    if (!m) throw new Error(`not a decimal number: ${JSON.stringify(s)}`);
    const frac = m[3] ?? "";
    const n = BigInt(m[2]! + frac) * (m[1] ? -1n : 1n);
    return Dec.of(n, 10n ** BigInt(frac.length));
  }

  static readonly ZERO = Dec.of(0n);
  static readonly ONE = Dec.of(1n);

  add(o: Dec): Dec {
    return Dec.of(this.num * o.den + o.num * this.den, this.den * o.den);
  }
  sub(o: Dec): Dec {
    return Dec.of(this.num * o.den - o.num * this.den, this.den * o.den);
  }
  mul(o: Dec): Dec {
    return Dec.of(this.num * o.num, this.den * o.den);
  }
  /** Division by zero is a caller error; calculators check denominators first and report "unavailable". */
  div(o: Dec): Dec {
    if (o.num === 0n) throw new Error("division by zero");
    return Dec.of(this.num * o.den, this.den * o.num);
  }
  neg(): Dec {
    return Dec.of(-this.num, this.den);
  }
  cmp(o: Dec): -1 | 0 | 1 {
    const a = this.num * o.den;
    const b = o.num * this.den;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  isZero(): boolean {
    return this.num === 0n;
  }
  isNeg(): boolean {
    return this.num < 0n;
  }
  isPos(): boolean {
    return this.num > 0n;
  }
  isInteger(): boolean {
    return this.den === 1n;
  }
  static min(a: Dec, b: Dec): Dec {
    return a.cmp(b) <= 0 ? a : b;
  }

  /** Exact value as "n/d" (or "n" when whole). */
  exact(): string {
    return this.den === 1n ? this.num.toString() : `${this.num}/${this.den}`;
  }

  /** Smallest integer >= value. */
  ceilInt(): bigint {
    const q = this.num / this.den;
    return this.num > 0n && this.num % this.den !== 0n ? q + 1n : q;
  }

  /**
   * Fixed-point string with `places` decimals.
   * half_up rounds .5 away from zero; ceil rounds toward +infinity; floor toward -infinity.
   */
  toFixed(places: number, mode: Rounding = "half_up"): string {
    const scale = 10n ** BigInt(places);
    const scaled = this.num * scale;
    let q = scaled / this.den; // truncates toward zero
    const r = scaled % this.den;
    if (r !== 0n) {
      if (mode === "ceil" && scaled > 0n) q += 1n;
      else if (mode === "floor" && scaled < 0n) q -= 1n;
      else if (mode === "half_up") {
        const twice = (r < 0n ? -r : r) * 2n;
        if (twice >= this.den) q += scaled < 0n ? -1n : 1n;
      }
    }
    const neg = q < 0n;
    const abs = (neg ? -q : q).toString().padStart(places + 1, "0");
    const int = places ? abs.slice(0, -places) : abs;
    const frac = places ? `.${abs.slice(-places)}` : "";
    return `${neg ? "-" : ""}${int}${frac}`;
  }
}

export type Rounding = "half_up" | "ceil" | "floor";

function gcd(a: bigint, b: bigint): bigint {
  while (b) [a, b] = [b, a % b];
  return a === 0n ? 1n : a;
}
