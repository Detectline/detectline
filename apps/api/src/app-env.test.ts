import assert from "node:assert/strict";
import { test } from "node:test";
import { envCheckName, envSubject, parseAppEnv } from "./app-env";

test("parseAppEnv: only staging is special, everything else is production", () => {
  assert.equal(parseAppEnv("staging"), "staging");
  assert.equal(parseAppEnv(" Staging "), "staging");
  assert.equal(parseAppEnv(undefined), "production");
  assert.equal(parseAppEnv(""), "production");
  assert.equal(parseAppEnv("production"), "production");
  assert.equal(parseAppEnv("stage"), "production");
});

test("envSubject: the email subject is marked on staging", () => {
  assert.equal(envSubject("Confirm your email", "staging"), "[staging] Confirm your email");
  assert.equal(envSubject("Confirm your email", "production"), "Confirm your email");
});

test("envCheckName: the check name is marked on staging, the device suffix comes after", () => {
  assert.equal(envCheckName("Detectline", "staging"), "Detectline [staging]");
  assert.equal(envCheckName("Detectline approval", "staging"), "Detectline approval [staging]");
  assert.equal(envCheckName("Detectline", "production"), "Detectline");
});
