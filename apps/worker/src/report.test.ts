/**
 * Video upload: the request format and error cases against a fake api.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

let server: Server;
let status = 201;
const received: Array<{ url: string; type?: string; token?: string; bytes: number }> = [];

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        url: req.url ?? "",
        type: req.headers["content-type"],
        token: req.headers["x-internal-token"] as string | undefined,
        bytes: Buffer.concat(chunks).length,
      });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 201 ? JSON.stringify({ videoKey: "run-1/video.webm" }) : "{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  // env.ts reads these values at call time
  process.env.API_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.INTERNAL_API_TOKEN = "test-token";
});

after(() => new Promise<void>((r) => server.close(() => r())));

const { uploadRunVideo } = await import("./report");

describe("uploadRunVideo", () => {
  it("sends the WebM with the token to /internal/runs/:id/video and returns the key", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dl-upload-"));
    try {
      const file = path.join(dir, "v.webm");
      await writeFile(file, Buffer.alloc(2048, 1));
      status = 201;
      received.length = 0;
      assert.equal(await uploadRunVideo("run-1", file), "run-1/video.webm");
      assert.deepEqual(received, [
        { url: "/internal/runs/run-1/video", type: "video/webm", token: "test-token", bytes: 2048 },
      ]);

      // If the api doesn't support it yet (404): doesn't throw, just undefined
      status = 404;
      assert.equal(await uploadRunVideo("run-1", file), undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends no request for an empty or missing file", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dl-upload-"));
    try {
      const empty = path.join(dir, "empty.webm");
      await writeFile(empty, "");
      received.length = 0;
      assert.equal(await uploadRunVideo("run-1", empty), undefined);
      assert.equal(await uploadRunVideo("run-1", path.join(dir, "missing.webm")), undefined);
      assert.equal(received.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
