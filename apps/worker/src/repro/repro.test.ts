/**
 * The repro file generator (packages/shared/src/repro.ts): every step type, masked values, skipped steps
 * and security. The file is code to run on the developer's machine, so no text from the steps may turn into
 * code: the generated file is inspected with the TypeScript parser and only expressions of the expected shape are allowed.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import ts from "typescript";
import { buildReproSpec, type ReproInput, type StepResult } from "@detectline/shared";

const BASE = "https://preview-41.shop.example/";

let seq = 0;
const step = (action: string, input: Record<string, unknown>, ok = true): StepResult => ({
  index: seq++,
  action,
  input,
  detail: "x",
  ok,
});

function spec(steps: StepResult[], over: Partial<ReproInput> = {}) {
  return buildReproSpec({
    runId: "3f2a9c1e-0000-4000-8000-000000000001",
    baseUrl: BASE,
    flowName: "cart",
    status: "failed",
    steps,
    ...over,
  });
}

/** Lines in the test body (dl. calls and comments). */
function bodyLines(content: string): string[] {
  const start = content.indexOf("await dl.goto(BASE_URL);");
  const end = content.indexOf("await dl.reportSiteErrors();");
  return content
    .slice(start, end)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(1);
}

/**
 * Does the file's structure match the expected pattern? At the top level only imports, the BASE_URL
 * constant, test.use, test(...) and helpers; in the test body only `await dl.<method>(<literals>)`.
 * Arguments may only be string/number literals, objects of literals, or `process.env.DETECTLINE_* ?? ""`.
 */
function assertSafeStructure(content: string) {
  const sf = ts.createSourceFile("repro.spec.ts", content, ts.ScriptTarget.Latest, true);
  const diagnostics = (sf as unknown as { parseDiagnostics: ts.Diagnostic[] }).parseDiagnostics;
  assert.equal(diagnostics.length, 0, "the file must have no syntax errors");

  const helperNames = new Set<string>();
  let testCall: ts.CallExpression | undefined;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      assert.equal((stmt.moduleSpecifier as ts.StringLiteral).text, "@playwright/test");
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      helperNames.add(stmt.name.text);
      continue;
    }
    if (ts.isVariableStatement(stmt)) continue; // BASE_URL and helper constants
    if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
      const callee = stmt.expression.expression.getText(sf);
      if (callee === "test.use") continue;
      if (callee === "test") {
        assert.equal(testCall, undefined, "there must be a single test");
        testCall = stmt.expression;
        continue;
      }
    }
    assert.fail(`unexpected top-level statement: ${stmt.getText(sf).slice(0, 80)}`);
  }
  assert.ok(helperNames.has("detectline"));
  assert.ok(testCall);
  const [title, fn] = testCall.arguments;
  assert.ok(title && ts.isStringLiteral(title));
  assert.ok(fn && ts.isArrowFunction(fn) && ts.isBlock(fn.body));

  const isSafeArg = (node: ts.Expression): boolean => {
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) return true;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (ts.isIdentifier(node)) return node.text === "BASE_URL";
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.every(
        (p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && isSafeArg(p.initializer),
      );
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
    ) {
      return (
        /^process\.env\.DETECTLINE_[A-Z0-9_]+$/.test(node.left.getText(sf)) &&
        ts.isStringLiteral(node.right) &&
        node.right.text === ""
      );
    }
    return false;
  };

  const calls: string[] = [];
  for (const stmt of fn.body.statements) {
    const text = stmt.getText(sf);
    if (ts.isExpressionStatement(stmt) && ts.isAwaitExpression(stmt.expression)) {
      const call = stmt.expression.expression;
      assert.ok(ts.isCallExpression(call), text);
      const callee = call.expression;
      assert.ok(
        ts.isPropertyAccessExpression(callee) && callee.expression.getText(sf) === "dl",
        `sadece dl.<yöntem> çağrılabilir: ${text}`,
      );
      assert.ok(call.arguments.every(isSafeArg), `unsafe argument: ${text}`);
      calls.push(callee.name.text);
      continue;
    }
    // test.setTimeout(...) ve const dl = await detectline(...)
    assert.ok(
      text.startsWith("test.setTimeout(") || text.startsWith("const dl = await detectline(page"),
      `unexpected statement: ${text}`,
    );
  }
  return calls;
}

describe("buildReproSpec", () => {
  it("every step type becomes the right call; the file has a safe structure", () => {
    const { content, filename } = spec([
      step("goto", { url: "https://preview-41.shop.example/cart?x=1#top" }),
      step("goto", { url: "https://payments.example/checkout" }),
      step("click", { role: "button", name: "Empty cart", on_dialog: "dismiss" }),
      step("fill", { role: "textbox", name: "Kupon", value: "TEST10" }),
      step("hover", { role: "button", name: "Categories" }),
      step("select_option", { name: "Country", option: "Germany" }),
      step("press_key", { key: "Enter" }),
      step("wait_for", { text: "Loaded", timeoutMs: 8000 }),
      step("wait_for", { role: "button", name: "Pay" }),
      step("assert_text", { text: "Sepet", negate: true }),
      step("check_amount", { label: "KDV", formula: "(1000-1000*0,10)*0,20" }),
      step("switch_to_frame", { target: "card form" }),
      step("switch_tab", { tab: 1 }),
      step("upload_file", { role: "button", name: "Avatar", kind: "image" }),
      step("look", { reason: "first view" }),
      step("finish", { passed: false, summary: "VAT is wrong." }),
    ]);
    assert.equal(filename, "detectline-3f2a9c1e.spec.ts");
    assert.deepEqual(
      bodyLines(content).filter((l) => l.startsWith("await")),
      [
        'await dl.goto("/cart?x=1#top");',
        'await dl.goto("https://payments.example/checkout");',
        'await dl.click("button", "Empty cart", { dialog: "dismiss" });',
        'await dl.fill("textbox", "Kupon", "TEST10");',
        'await dl.hover("button", "Categories");',
        'await dl.selectOption("Country", "Germany");',
        'await dl.pressKey("Enter");',
        'await dl.waitFor({ text: "Loaded", timeoutMs: 8000 });',
        'await dl.waitFor({ role: "button", name: "Pay" });',
        'await dl.assertText("Sepet", { negate: true });',
        'await dl.checkAmount("KDV", 180, "(1000-1000*0,10)*0,20");',
        'await dl.switchToFrame("card form");',
        "await dl.switchTab(1);",
        'await dl.upload("button", "Avatar", "image");',
      ],
    );
    assert.match(content, /\/\/ Detectline looked at a screenshot here/);
    assertSafeStructure(content);
  });

  it("masked values aren't written to the file, they're read from env and listed at the top", () => {
    seq = 10;
    const { content } = spec([
      step("fill", { role: "textbox", name: "Card number", value: "****1111" }),
      step("fill", { role: "textbox", name: "Password", value: "****" }),
      step("fill", { role: "textbox", name: "Code", value: "[REDACTED_OTP]" }),
      step("fill_credential", {
        account: "Admin user",
        field: "password",
        role: "textbox",
        name: "Şifre",
      }),
      step("fill_credential", {
        account: "Admin user",
        field: "username",
        role: "textbox",
        name: "E-posta",
      }),
      step("assert_text", { text: "Token [REDACTED_TOKEN] shown" }),
    ]);
    const lines = bodyLines(content).filter((l) => l.startsWith("await"));
    assert.deepEqual(lines, [
      'await dl.fill("textbox", "Card number", process.env.DETECTLINE_FILL_10 ?? "");',
      'await dl.fill("textbox", "Password", process.env.DETECTLINE_FILL_11 ?? "");',
      'await dl.fill("textbox", "Code", process.env.DETECTLINE_FILL_12 ?? "");',
      'await dl.fill("textbox", "Şifre", process.env.DETECTLINE_ACCOUNT_ADMIN_USER_PASSWORD ?? "");',
      'await dl.fill("textbox", "E-posta", process.env.DETECTLINE_ACCOUNT_ADMIN_USER_USERNAME ?? "");',
    ]);
    assert.match(content, /contains a masked value; skipped/);
    assert.doesNotMatch(content, /\*\*\*\*1111|\[REDACTED_OTP\]|\[REDACTED_TOKEN\]/);
    for (const env of ["DETECTLINE_FILL_10", "DETECTLINE_ACCOUNT_ADMIN_USER_PASSWORD"]) {
      assert.match(content.split("import {")[0]!, new RegExp(`//\\s+${env}\\s`));
    }
    assertSafeStructure(content);
  });

  it("actions the agent couldn't do are skipped; failed checks are marked and counted", () => {
    seq = 20;
    const { content } = spec([
      step("click", { role: "button", name: "Does not exist" }, false),
      step("assert_text", { text: "Order received" }, false),
      step("check_amount", { label: "Total", formula: "1080" }, false),
      step("check_amount", { label: "Bad", formula: "1080+abc" }, false),
      step("timeout", {}, false),
    ]);
    const lines = bodyLines(content);
    assert.deepEqual(lines, [
      "// Step 20 (click) failed during the run; skipped.",
      "// Failed during the Detectline run: the problem shows here.",
      'await dl.assertText("Order received");',
      "// Failed during the Detectline run: the problem shows here.",
      'await dl.checkAmount("Total", 1080, "1080");',
      "// Step 23: the amount formula could not be read; skipped.",
      "// Step 24 (timeout) failed during the run; skipped.",
    ]);
    assert.match(content, /\/\/ 3 checks failed during the run/);
    const passed = spec([step("assert_text", { text: "ok" })], { status: "passed" }).content;
    assert.match(passed, /Every check passed during the run/);
  });

  it("device profile and header info", () => {
    const { content } = spec([], {
      device: "galaxy_s24",
      prNumber: 41,
      prTitle: "Coupon discount",
      summary: "VAT shows 200,00 instead of 180,00.",
    });
    assert.match(
      content,
      /test\.use\(\{ \.\.\.\{"viewport":\{"width":360,"height":780\}.*"isMobile":true.*locale: "en-US" \}\);/,
    );
    assert.match(content, /\/\/ Pull request #41: Coupon discount/);
    assert.match(content, /\/\/ Detectline said: VAT shows 200,00 instead of 180,00\./);
    assert.match(
      content,
      /const BASE_URL = process\.env\.BASE_URL \|\| "https:\/\/preview-41\.shop\.example\/";/,
    );
  });

  it("malicious text doesn't turn into code (string, newline and comment escapes)", () => {
    const LS = String.fromCharCode(0x2028);
    const PS = String.fromCharCode(0x2029);
    const evil = [
      `"); require("child_process").execSync("calc"); ("`,
      "`${require('fs')}`",
      `x\nrequire("child_process")`,
      `x${LS}require("child_process")`,
      `x${PS}require("child_process")`,
      "x */ require('child_process') /*",
      "x\r\nrequire('child_process')",
      "\\\"); require('child_process'); //",
    ];
    seq = 30;
    const steps = evil.flatMap((e) => [
      step("click", { role: e, name: e, on_dialog: e }),
      step("fill", { role: "textbox", name: e, value: e }),
      step("goto", { url: e }),
      step("assert_text", { text: e, negate: e }),
      step("check_amount", { label: e, formula: "1" }),
      step("wait_for", { text: e, timeoutMs: e }),
      step("press_key", { key: e }),
      step("switch_to_frame", { target: e }),
      step("upload_file", { role: e, name: e, kind: e }),
      step("fill_credential", { account: e, field: "password", name: e }),
      step(e, { a: e }),
    ]);
    const { content } = spec(steps, {
      flowName: evil.join(" "),
      summary: evil.join(" "),
      prTitle: evil.join(" "),
      runId: evil[0]!,
    });
    const calls = assertSafeStructure(content);
    assert.ok(calls.length > 40);
    // Malicious text only inside string literals and comments
    const sf = ts.createSourceFile("r.ts", content, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        assert.notEqual(node.text, "require", "no require identifier may appear");
        assert.notEqual(node.text, "execSync");
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    // Comment lines stay single lines: other line separators are escaped or dropped
    assert.ok(!content.includes(LS) && !content.includes(PS));
  });
});
