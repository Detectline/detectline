#!/usr/bin/env node
// Detectline CLI: start a test on a URL, wait for the result, exit 0 when it passes.
// No dependencies; needs Node 18.17 or later.
import { parseArgs } from "node:util";

const API = (process.env.DETECTLINE_API_URL || "https://detectline.ai/api").replace(/\/+$/, "");
const KEY = process.env.DETECTLINE_API_KEY || "";
const DEVICES = ["desktop", "galaxy_s24", "pixel_10_pro", "iphone_17_pro"];
const POLL_MS = Number(process.env.DETECTLINE_POLL_MS || 5000);

const HELP = `Detectline CLI

Usage:
  detectline run --project <owner/repo> --url <https://…> [options]
  detectline status <run-id> [--json]
  detectline projects [--json]

Options for run:
  --flow <name>          Run one of the project's saved flows, like "Checkout"
  --instructions <text>  What to test, in plain words (default: the main pages and flows);
                         with --flow, added to the saved flow
  --name <text>          A name for the test
  --device <device>      desktop (default), galaxy_s24, pixel_10_pro or iphone_17_pro
  --no-wait              Start the test and exit without waiting for the result
  --timeout <minutes>    Stop waiting after this many minutes (default 30)
  --json                 Print the result as JSON

Environment:
  DETECTLINE_API_KEY     A team API key (Team page in Detectline). Required.
  DETECTLINE_API_URL     Defaults to https://detectline.ai/api

Exit codes: 0 passed (or started with --no-wait), 1 the test found problems,
2 the test couldn't run or something went wrong.`;

class CliError extends Error {}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${KEY}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json" } : {}),
        "user-agent": "detectline-cli/0.1.0",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new CliError(`Couldn't reach Detectline at ${API}: ${err.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401)
      throw new CliError("The API key was not accepted. Check DETECTLINE_API_KEY.");
    const detail = data.issues?.map((i) => `${i.field}: ${i.message}`).join(", ");
    throw new CliError(data.message || detail || data.error || `Detectline answered ${res.status}`);
  }
  return data;
}

const money = (n) => (typeof n === "number" ? `$${n.toFixed(2)}` : "–");

function printRun(run) {
  const mark = {
    passed: "✔ Passed",
    failed: "✖ Found problems",
    error: "! Couldn't finish",
    cancelled: "Cancelled",
  }[run.status];
  console.log(
    `${mark ?? run.status}  ${run.name} on ${run.url}${run.device !== "desktop" ? ` (${run.device})` : ""}`,
  );
  if (run.summary) console.log(`  ${run.summary}`);
  for (const p of run.problems ?? []) console.log(`  - ${p.what}${p.where ? ` (${p.where})` : ""}`);
  if (run.chargedUsd !== null && run.chargedUsd !== undefined)
    console.log(`  Charged ${money(run.chargedUsd)}`);
  console.log(`  ${run.detailsUrl}`);
  if (run.reproUrl) console.log(`  Playwright test: ${run.reproUrl}`);
}

const exitFor = (status) => (status === "passed" ? 0 : status === "failed" ? 1 : 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(values) {
  if (!values.project || !values.url)
    throw new CliError("run needs --project and --url. See detectline --help.");
  if (values.device && !DEVICES.includes(values.device))
    throw new CliError(`--device must be one of: ${DEVICES.join(", ")}`);
  const started = await api("POST", "/v1/runs", {
    project: values.project,
    url: values.url,
    ...(values.instructions && { instructions: values.instructions }),
    ...(values.flow && { flow: values.flow }),
    ...(values.name && { name: values.name }),
    ...(values.device && { device: values.device }),
  });
  if (!values.json)
    console.error(
      `Started ${started.id} (estimate ${money(started.estimateUsd)}). ${started.detailsUrl}`,
    );
  if (values["no-wait"]) {
    if (values.json) console.log(JSON.stringify(started, null, 2));
    return 0;
  }
  const deadline = Date.now() + Number(values.timeout || 30) * 60_000;
  let current = started;
  while (!current.done) {
    if (Date.now() > deadline) {
      console.error(
        `Stopped waiting after ${values.timeout || 30} minutes. The test keeps running: ${current.detailsUrl}`,
      );
      return 2;
    }
    await sleep(POLL_MS);
    current = await api("GET", `/v1/runs/${started.id}`);
  }
  if (values.json) console.log(JSON.stringify(current, null, 2));
  else printRun(current);
  return exitFor(current.status);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      project: { type: "string" },
      url: { type: "string" },
      instructions: { type: "string" },
      flow: { type: "string" },
      name: { type: "string" },
      device: { type: "string" },
      "no-wait": { type: "boolean" },
      timeout: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [command, arg] = positionals;
  if (values.version) {
    console.log("0.1.0");
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 2;
  }
  if (!KEY)
    throw new CliError("Set DETECTLINE_API_KEY to a team API key (Team page in Detectline).");
  switch (command) {
    case "run":
      return run(values);
    case "status": {
      if (!arg) throw new CliError("status needs a run id.");
      const r = await api("GET", `/v1/runs/${encodeURIComponent(arg)}`);
      if (values.json) console.log(JSON.stringify(r, null, 2));
      else if (!r.done) console.log(`${r.status}  ${r.name} on ${r.url}\n  ${r.detailsUrl}`);
      else printRun(r);
      return r.done ? exitFor(r.status) : 0;
    }
    case "projects": {
      const { projects } = await api("GET", "/v1/projects");
      if (values.json) console.log(JSON.stringify(projects, null, 2));
      else for (const p of projects) console.log(p.name);
      return 0;
    }
    default:
      throw new CliError(`Unknown command "${command}". See detectline --help.`);
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(
      err instanceof CliError || err?.code?.startsWith?.("ERR_PARSE_ARGS")
        ? `detectline: ${err.message}`
        : err,
    );
    process.exit(2);
  },
);
