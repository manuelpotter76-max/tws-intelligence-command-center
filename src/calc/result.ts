import { Dec, type Rounding } from "./decimal";

/**
 * Typed tool result (7C "Tool and calculation contracts").
 * - status "invalid": inputs failed validation; no outputs at all.
 * - status "success": every requested output is either a value or explicitly unavailable.
 * - An output is "unavailable" (never 0) when its denominator is zero or a
 *   precondition is not met (DATA01).
 */
export const CALC_VERSION = "calc-1.0";

export type Unit = "USD" | "count" | "ratio" | "percent" | "hours" | "USD/hour";

export interface OutputValue {
  value: string; // rounded for display
  exact: string; // exact rational, e.g. "1000/3"
  unit: Unit;
  rounding: string; // documented rounding rule
}
export interface Unavailable {
  unavailable: true;
  reason: string;
}
export type Output = OutputValue | Unavailable;

export interface ToolResult {
  status: "success" | "invalid";
  tool: string;
  version: string;
  inputs: Record<string, unknown>;
  outputs: Record<string, Output>;
  warnings: string[];
  assumptions: string[];
  errors: { field: string; message: string }[];
  /** Advice gates, e.g. "no positive spend recommendation" (DT092/DT072). */
  blocks: string[];
}

export const isValue = (o: Output | undefined): o is OutputValue => !!o && !("unavailable" in o);

/** Collects validation errors and builds outputs. */
export class Calc {
  readonly errors: ToolResult["errors"] = [];
  readonly outputs: Record<string, Output> = {};
  readonly warnings: string[] = [];
  readonly blocks: string[] = [];

  readonly tool: string;
  readonly raw: Record<string, unknown>;
  readonly assumptions: string[];

  constructor(tool: string, raw: Record<string, unknown>, assumptions: string[] = []) {
    this.tool = tool;
    this.raw = raw;
    this.assumptions = assumptions;
  }

  private read(field: string, required: boolean): Dec | null {
    const v = this.raw[field];
    if (v === undefined || v === null || v === "") {
      if (required) this.errors.push({ field, message: "required" });
      return null;
    }
    if (typeof v === "number") {
      // Numbers are accepted only if they are exact, finite and written plainly.
      if (!Number.isFinite(v)) {
        this.errors.push({ field, message: "must be a finite number" });
        return null;
      }
      return this.parse(field, String(v));
    }
    if (typeof v !== "string") {
      this.errors.push({ field, message: "must be a decimal number" });
      return null;
    }
    return this.parse(field, v);
  }

  private parse(field: string, s: string): Dec | null {
    try {
      return Dec.parse(s);
    } catch {
      this.errors.push({ field, message: "must be a plain decimal number (no exponents)" });
      return null;
    }
  }

  /** Any finite signed value. */
  num(field: string, required = true): Dec | null {
    return this.read(field, required);
  }
  /** Money or cost that must be >= 0. */
  nonneg(field: string, required = true): Dec | null {
    const d = this.read(field, required);
    if (d && d.isNeg()) {
      this.errors.push({ field, message: "must be zero or more" });
      return null;
    }
    return d;
  }
  /** Observed count: whole number >= 0. */
  count(field: string, required = true): Dec | null {
    const d = this.read(field, required);
    if (d && (d.isNeg() || !d.isInteger())) {
      this.errors.push({ field, message: "must be a whole number, zero or more" });
      return null;
    }
    return d;
  }
  /** Rate or probability in [0, 1]. */
  rate(field: string, required = true, opts: { below1?: boolean } = {}): Dec | null {
    const d = this.read(field, required);
    if (!d) return null;
    if (d.isNeg() || d.cmp(Dec.ONE) > 0 || (opts.below1 && d.cmp(Dec.ONE) === 0)) {
      this.errors.push({ field, message: opts.below1 ? "must be at least 0 and below 1" : "must be between 0 and 1" });
      return null;
    }
    return d;
  }
  bool(field: string): boolean {
    return this.raw[field] === true || this.raw[field] === "true";
  }

  set(name: string, value: Dec, unit: Unit, places = 2, mode: Rounding = "half_up") {
    this.outputs[name] = {
      value: value.toFixed(places, mode),
      exact: value.exact(),
      unit,
      rounding: `${mode}, ${places} decimals`,
    };
  }
  setCount(name: string, value: bigint, rule: string) {
    this.outputs[name] = { value: value.toString(), exact: value.toString(), unit: "count", rounding: rule };
  }
  unavailable(name: string, reason: string) {
    this.outputs[name] = { unavailable: true, reason };
  }
  /** value = a / b, or unavailable when b is zero or missing. */
  ratio(name: string, a: Dec | null, b: Dec | null, unit: Unit, places = 2, mode: Rounding = "half_up") {
    if (!a || !b) return this.unavailable(name, "input not provided");
    if (b.isZero()) return this.unavailable(name, "denominator is zero");
    this.set(name, a.div(b), unit, places, mode);
  }

  result(): ToolResult {
    const invalid = this.errors.length > 0;
    return {
      status: invalid ? "invalid" : "success",
      tool: this.tool,
      version: CALC_VERSION,
      inputs: this.raw,
      outputs: invalid ? {} : this.outputs,
      warnings: invalid ? [] : this.warnings,
      assumptions: this.assumptions,
      errors: this.errors,
      blocks: invalid ? [] : this.blocks,
    };
  }
}
