/**
 * Result and start reports: retrying while the api is briefly down during a deploy.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import type { RunResult } from "@detectline/shared";

const { reportResult, reportStarted } = await import("./report");
process.env.INTERNAL_API_TOKEN = "test-token";

const RESULT: RunResult = { status: "passed", summary: "ok", steps: [] };
const DELAYS = [50, 100, 200, 400];
const servers: Server[] = [];

/** The next behavior for each request: an HTTP code or "reset" (cutting the connection without a response). */
function api(behaviour: Array<number | "reset">) {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const b = behaviour[Math.min(calls, behaviour.length - 1)] ?? 200;
      calls += 1;
      if (b === "reset") return void req.socket.destroy();
      res.writeHead(b, { connection: "close" }).end("{}");
    });
  });
  servers.push(server);
  return {
    calls: () => calls,
    listen: async (port = 0) => {
      await new Promise<void>((r) => server.listen(port, "127.0.0.1", r));
      const { port: p } = server.address() as AddressInfo;
      process.env.API_URL = `http://127.0.0.1:${p}`;
      return p;
    },
  };
}

/** A free port: reserved and released, then the api opens on it. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  process.env.API_URL = `http://127.0.0.1:${port}`;
  return port;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    if (s.listening) await new Promise((r) => s.close(r));
  }
});

describe("retries when reporting to the api", () => {
  it("the result of a run that finished while the api was down arrives once it's up", async () => {
    const port = await closedPort();
    const a = api([200]);
    const sending = reportResult("r", RESULT, DELAYS);
    await new Promise((r) => setTimeout(r, 120));
    await a.listen(port);
    await sending;
    assert.equal(a.calls(), 1);
  });

  it("if the connection is cut while sending the result it's resent; 409 isn't an error", async () => {
    const a = api(["reset", 409]);
    await a.listen();
    await reportResult("r", RESULT, DELAYS);
    assert.equal(a.calls(), 2);
  });

  it("if the api responded (500) the result isn't resent", async () => {
    const a = api([500]);
    await a.listen();
    await assert.rejects(reportResult("r", RESULT, DELAYS), /500/);
    assert.equal(a.calls(), 1);
  });

  it("throws once the attempts run out", async () => {
    await closedPort();
    await assert.rejects(reportResult("r", RESULT, [5, 5]));
  });

  it("the start report arrives once the api is up", async () => {
    const port = await closedPort();
    const a = api([200]);
    const starting = reportStarted("r", DELAYS);
    await new Promise((r) => setTimeout(r, 120));
    await a.listen(port);
    assert.equal(await starting, true);
  });

  it("the start request isn't resent if it may have arrived", async () => {
    const a = api(["reset", 200]);
    await a.listen();
    await assert.rejects(reportStarted("r", DELAYS));
    assert.equal(a.calls(), 1);
  });
});
