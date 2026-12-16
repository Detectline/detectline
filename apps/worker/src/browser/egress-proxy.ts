/**
 * All outgoing browser traffic (HTTP, HTTPS, WebSocket) goes through this proxy in the worker process.
 * The main layer of SSRF protection.
 *
 * Why: the context.route check (browser/session.ts) left two holes:
 * - DNS rebinding: the check resolved the name in Node and said "public IP", while Chromium resolved the
 *   name again itself when connecting; a malicious name can return an internal IP on the second lookup.
 * - WebSocket: context.route doesn't see WebSocket connections; a page could connect directly to an
 *   internal address like ws://10.0.0.5:6379.
 *
 * The proxy resolves the name once, checks every address and opens the connection to exactly that
 * verified IP: there's no second resolution, so rebinding is impossible. HTTPS and WebSocket go through a
 * CONNECT tunnel (the proxy doesn't open encrypted traffic). The context.route check stays as a second
 * layer. In local development with ALLOW_PRIVATE_TARGETS=true internal addresses are allowed.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect, isIP, type LookupFunction, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isPrivateIp } from "@detectline/shared/net";

export interface EgressProxyOptions {
  /** true: allow internal network addresses (local development and tests only). */
  allowPrivate: boolean;
  /** Name resolver (stubbed in tests). Default: the operating system's resolver. */
  lookup?: (host: string) => Promise<string[]>;
  /** true if the address isn't public (stubbed in tests). */
  isPrivate?: (ip: string) => boolean;
}

export interface EgressProxy {
  /** The proxy address for the browser (http://127.0.0.1:port). */
  url: string;
  /** Blocked connections ("host:port", at most 50): for logs and tests. */
  blocked: string[];
  close(): Promise<void>;
}

const MAX_BLOCKED_LOG = 50;
/** Headers belonging to the proxy itself, not forwarded to the other side. */
const HOP_BY_HOP = new Set(["proxy-connection", "proxy-authorization", "proxy-authenticate"]);

const defaultLookup = async (host: string) =>
  (await dnsLookup(host, { all: true })).map((a) => a.address);

/**
 * A resolver that opens connections only to verified addresses: Node doesn't ask DNS a second time.
 * Names can carry both IPv6 and IPv4 addresses and one may not work; autoSelectFamily tries them all.
 */
function fixedLookup(addresses: string[]): LookupFunction {
  const entries = addresses.map((address) => ({ address, family: isIP(address) }));
  return ((_host: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options?.all) cb(null, entries);
    else cb(null, entries[0]!.address, entries[0]!.family);
  }) as unknown as LookupFunction;
}

/** Splits "host:port" or "[::1]:443". */
function splitHostPort(raw: string, defaultPort: number): { host: string; port: number } {
  const m = raw.match(/^\[([^\]]+)\](?::(\d+))?$/) ?? raw.match(/^([^:]+)(?::(\d+))?$/);
  if (!m) return { host: raw, port: defaultPort };
  return { host: m[1]!, port: m[2] ? Number(m[2]) : defaultPort };
}

export async function startEgressProxy(opts: EgressProxyOptions): Promise<EgressProxy> {
  const lookup = opts.lookup ?? defaultLookup;
  const isPrivate = opts.isPrivate ?? isPrivateIp;
  const blocked: string[] = [];
  const sockets = new Set<Socket | Duplex>();
  const track = <T extends Socket | Duplex>(s: T): T => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
    return s;
  };

  /** Resolves the name once; the (all verified) addresses to connect to if allowed, otherwise null. */
  const resolve = async (rawHost: string, port: number): Promise<string[] | null> => {
    const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
    const deny = () => {
      if (blocked.length < MAX_BLOCKED_LOG) blocked.push(`${host}:${port}`);
      return null;
    };
    if (
      !opts.allowPrivate &&
      (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal"))
    ) {
      return deny();
    }
    let addresses: string[];
    try {
      addresses = isIP(host) ? [host] : await lookup(host);
    } catch {
      return deny();
    }
    if (addresses.length === 0) return deny();
    // Rejected if even one address is private (an attempt to get a connection to one with a mixed answer)
    if (!opts.allowPrivate && addresses.some((a) => isPrivate(a))) return deny();
    return addresses;
  };
  /** A TCP connection to one of the verified addresses (the name isn't resolved again). */
  const connectTo = (host: string, port: number, addresses: string[]) =>
    connect({ host, port, lookup: fixedLookup(addresses), autoSelectFamily: true });

  const server = createServer((req, res) => {
    // Plain HTTP: the browser sends the full URL (GET http://site/path)
    void (async () => {
      let target: URL;
      try {
        target = new URL(req.url ?? "");
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (target.protocol !== "http:") {
        res.writeHead(400).end();
        return;
      }
      const port = Number(target.port || 80);
      const addresses = await resolve(target.hostname, port);
      if (!addresses) {
        res.writeHead(403, { "content-type": "text/plain" }).end("Blocked by Detectline");
        return;
      }
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined && !HOP_BY_HOP.has(k)) headers[k] = v;
      }
      headers.host = target.host;
      const host = target.hostname.replace(/^\[|\]$/g, "");
      const upstream = httpRequest(
        {
          host,
          port,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
          // The connection opens to one of the verified addresses; the name isn't resolved again
          createConnection: () => connectTo(host, port, addresses),
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.rawHeaders as unknown as Record<string, string>);
          up.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      // If the browser gave up (e.g. a cancelled download) the other connection closes too
      res.on("close", () => upstream.destroy());
      req.pipe(upstream);
    })();
  });

  // HTTPS and WebSocket: a CONNECT tunnel; encrypted traffic is relayed both ways without being opened
  server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    client.on("error", () => client.destroy());
    void (async () => {
      const { host, port } = splitHostPort(req.url ?? "", 443);
      const addresses = await resolve(host, port);
      if (!addresses) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = track(connectTo(host, port, addresses));
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => {
        if (!client.destroyed) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        upstream.destroy();
      });
      client.on("close", () => upstream.destroy());
    })();
  });

  // Plain ws:// without a tunnel (browsers rarely send this): the request goes as is to the verified IP
  server.on("upgrade", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    track(client);
    client.on("error", () => client.destroy());
    void (async () => {
      let target: URL;
      try {
        target = new URL(req.url ?? "");
      } catch {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const port = Number(target.port || 80);
      const addresses = await resolve(target.hostname, port);
      if (!addresses) {
        client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const upstream = track(connectTo(target.hostname.replace(/^\[|\]$/g, ""), port, addresses));
      upstream.once("connect", () => {
        const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (!HOP_BY_HOP.has(req.rawHeaders[i]!.toLowerCase())) {
            lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          }
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy());
    })();
  });

  server.on("connection", (s) => track(s));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };

  return {
    url: `http://127.0.0.1:${port}`,
    blocked,
    close: async () => {
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
