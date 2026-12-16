/**
 * Evaluates check_amount formulas. The worker's tool and the repro file (repro.ts) use the same
 * function, so the expected amount is the same in both.
 */

/**
 * Safely evaluates a check_amount formula: numbers, + - * / and parentheses only.
 * Accepts a decimal comma (1000,50) and dot thousands separators (1.000,50).
 */
export function evaluateFormula(formula: string): number {
  const normalized = formula
    .replace(/\s+/g, "")
    // 1.000,50 -> 1000.50 ; 1000,5 -> 1000.5 (a comma inside a number is the decimal separator)
    .replace(
      /(\d{1,3}(?:\.\d{3})+),(\d+)/g,
      (_m, i: string, d: string) => `${i.replace(/\./g, "")}.${d}`,
    )
    .replace(/(\d),(\d)/g, "$1.$2")
    .replace(/×/g, "*")
    .replace(/÷/g, "/");
  if (!/^[0-9.+\-*/()]+$/.test(normalized)) {
    throw new Error(`Formula may only contain numbers, + - * / and parentheses: "${formula}"`);
  }
  // Simple recursive-descent parser (no eval)
  let pos = 0;
  const peek = () => normalized[pos];
  const number = (): number => {
    const m = /^\d+(?:\.\d+)?|^\.\d+/.exec(normalized.slice(pos));
    if (!m) throw new Error(`Cannot read the formula at "${normalized.slice(pos)}"`);
    pos += m[0].length;
    return Number(m[0]);
  };
  const factor = (): number => {
    if (peek() === "-") {
      pos++;
      return -factor();
    }
    if (peek() === "+") {
      pos++;
      return factor();
    }
    if (peek() === "(") {
      pos++;
      const v = expr();
      if (peek() !== ")") throw new Error("Unbalanced parentheses in formula");
      pos++;
      return v;
    }
    return number();
  };
  const term = (): number => {
    let v = factor();
    while (peek() === "*" || peek() === "/") {
      const op = normalized[pos++];
      const r = factor();
      v = op === "*" ? v * r : v / r;
    }
    return v;
  };
  const expr = (): number => {
    let v = term();
    while (peek() === "+" || peek() === "-") {
      const op = normalized[pos++];
      const r = term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const value = expr();
  if (pos !== normalized.length || !Number.isFinite(value)) {
    throw new Error(`Cannot read the formula: "${formula}"`);
  }
  return Math.round(value * 100) / 100;
}
