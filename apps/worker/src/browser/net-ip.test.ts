/** SSRF: non-public addresses are rejected however they're written. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertPublicHost, isPrivateIp } from "@detectline/shared/net";

const PRIVATE = [
  "127.0.0.1",
  "10.1.2.3",
  "169.254.169.254",
  "100.100.100.200",
  "168.63.129.16",
  "0.0.0.0",
  "::",
  "::1",
  "0:0:0:0:0:0:0:1",
  "::127.0.0.1",
  "::7f00:1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "0:0:0:0:0:ffff:7f00:1",
  "0000:0000:0000:0000:0000:ffff:127.0.0.1",
  "::FFFF:10.0.0.1",
  "::ffff:0:7f00:1",
  "64:ff9b::7f00:1",
  "64:ff9b:1::1",
  "2002:7f00:1::",
  "2001::1",
  "2001:0:1::",
  "2001:db8::1",
  "3fff::1",
  "100::1",
  "fc00::1",
  "fd12::1",
  "fe80::1",
  "fe80::1%eth0",
  "fec0::1",
  "ff02::1",
  "bozuk",
  "",
];
const PUBLIC = [
  "8.8.8.8",
  "1.1.1.1",
  "168.63.129.17",
  "2606:4700:4700::1111",
  "2a00:1450:4001:80b::200e",
  "2001:4860:4860::8888",
  "2620:fe::fe",
  "::ffff:8.8.8.8",
  "::ffff:808:808",
];

describe("isPrivateIp", () => {
  for (const ip of PRIVATE) it(`private: ${ip || "(empty)"}`, () => assert.equal(isPrivateIp(ip), true));
  for (const ip of PUBLIC) it(`public: ${ip}`, () => assert.equal(isPrivateIp(ip), false));
});

describe("assertPublicHost", () => {
  it("rejects bracketed internal addresses", async () => {
    for (const h of ["[::1]", "[::ffff:7f00:1]", "[::7f00:1]", "[2002:7f00:1::]", "127.0.0.1"]) {
      await assert.rejects(assertPublicHost(h), h);
    }
    await assertPublicHost("[2606:4700:4700::1111]");
  });
});
