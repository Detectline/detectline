/**
 * In production the worker doesn't get the whole .env (docker-compose.prod.yml): every setting the worker
 * reads must be on the list, and other services' secrets must not.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { browserEnv } from "./browser/browser-env";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8").replace(/\r/g, "");

// Only meaningful in local development, or coming from the image itself
const NOT_IN_COMPOSE = new Set([
  "NODE_ENV",
  "HEADLESS",
  "ALLOW_PRIVATE_TARGETS",
  "TRAINING_TRACES_DIR",
  "RUN_VIDEO_DIR",
  // The api hands each test its team's key; ANTHROPIC_API_KEY is only for the local CLI tools
  "ANTHROPIC_API_KEY",
]);

const worker = read("../../../docker-compose.prod.yml").match(
  /\n  worker:\n([\s\S]*?)\n  \w+:\n/,
)![1]!;
const listed = new Set([...worker.matchAll(/^ {6}([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]!));

describe("docker-compose.prod.yml worker environment", () => {
  it("the whole .env isn't passed", () => {
    assert.doesNotMatch(worker, /^\s*env_file:/m);
  });

  it("every variable the worker reads is on the list", () => {
    const src = read("./env.ts");
    const used = new Set([
      ...[...src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]!),
      ...[...src.matchAll(/required\("([A-Z0-9_]+)"\)/g)].map((m) => m[1]!),
    ]);
    assert.ok(used.size > 10);
    assert.deepEqual(
      [...used].filter((n) => !listed.has(n) && !NOT_IN_COMPOSE.has(n)),
      [],
    );
  });

  it("other services' secrets aren't on the list", () => {
    for (const n of ["SECRETS_KEY", "BETTER_AUTH_SECRET", "POSTGRES_PASSWORD", "DATABASE_URL"]) {
      assert.ok(!listed.has(n), n);
    }
  });
});

describe("browserEnv", () => {
  it("the worker's secrets don't pass to the browser process, system settings do", () => {
    assert.deepEqual(
      browserEnv({
        PATH: "/bin",
        Path: "C:/x",
        HOME: "/home/pwuser",
        PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
        ANTHROPIC_API_KEY: "a",
        INTERNAL_API_TOKEN: "b",
        REDIS_URL: "c",
      }),
      {
        PATH: "/bin",
        Path: "C:/x",
        HOME: "/home/pwuser",
        PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright",
      },
    );
  });
});
