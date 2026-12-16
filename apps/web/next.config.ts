import path from "node:path";
import type { NextConfig } from "next";

// The api's internal address. Rewrites are fixed at build time: passed as a build arg in the Docker image.
const API_URL = process.env.API_URL ?? "http://localhost:4000";

const nextConfig: NextConfig = {
  // The shared package ships TypeScript source; let Next compile it
  transpilePackages: ["@detectline/shared"],
  devIndicators: false,

  // Timeout for requests rewrites forward to the api. Next's default is 30 seconds, but the MCP
  // get_result tool waits up to 55 seconds for a test and got a 500 at 30. Cloudflare cuts requests
  // at 100 seconds; this stays below that.
  experimental: { proxyTimeout: 90_000 },

  // For the Docker image: collect only the files needed to run into .next/standalone.
  // It's a monorepo, so file tracing starts at the root.
  ...(process.env.NEXT_OUTPUT === "standalone"
    ? { output: "standalone" as const, outputFileTracingRoot: path.resolve(process.cwd(), "../..") }
    : {}),

  // The browser only talks to the site's own address; these requests are forwarded to the api.
  // So the session cookie is the site's own cookie and the api never needs to be exposed.
  // The demo store (public/demo-store) is plain HTML: a fixed CSP instead of the middleware's nonce CSP
  async headers() {
    return [
      {
        source: "/demo-store/:path*",
        headers: [
          {
            key: "content-security-policy",
            value:
              "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'self'; object-src 'none'",
          },
          { key: "x-robots-tag", value: "noindex" },
        ],
      },
    ];
  },

  async rewrites() {
    return [
      { source: "/api/auth/:path*", destination: `${API_URL}/api/auth/:path*` },
      // Admin panel (api: admin/guard.ts): needs the secret key, an admin email, 2FA and unlocking
      { source: "/api/admin/:path*", destination: `${API_URL}/admin/:path*` },
      // Environment (staging / production): a "Staging" label on staging pages (EnvBanner)
      { source: "/api/env", destination: `${API_URL}/env` },
      // Linking a GitHub installation to the account (going to install, coming back from GitHub, confirming)
      { source: "/api/github/:path*", destination: `${API_URL}/github/:path*` },
      // Dashboard: live refresh of running tests, usage and problem screenshots
      { source: "/api/me/active", destination: `${API_URL}/me/active` },
      { source: "/api/me/usage", destination: `${API_URL}/me/usage` },
      // Adding, editing and deleting project notes (Projects page)
      { source: "/api/me/projects/:path*", destination: `${API_URL}/me/projects/:path*` },
      // Teams: picker, members, invitations and accepting invitations
      { source: "/api/me/teams", destination: `${API_URL}/me/teams` },
      { source: "/api/me/teams/:path*", destination: `${API_URL}/me/teams/:path*` },
      { source: "/api/me/team", destination: `${API_URL}/me/team` },
      { source: "/api/me/team/:path*", destination: `${API_URL}/me/team/:path*` },
      { source: "/api/invitations/:path*", destination: `${API_URL}/invitations/:path*` },
      { source: "/api/me/github", destination: `${API_URL}/me/github` },
      // Approving a test from the link in Slack
      { source: "/api/me/approvals", destination: `${API_URL}/me/approvals` },
      { source: "/api/me/approvals/:path*", destination: `${API_URL}/me/approvals/:path*` },
      // Deleting the account (Settings)
      { source: "/api/me/account/:path*", destination: `${API_URL}/me/account/:path*` },
      // Settings: changing the password with an email code
      { source: "/api/me/password", destination: `${API_URL}/me/password` },
      // Verification for sensitive actions: method and email code (api: teams/step-up.ts)
      { source: "/api/me/step-up", destination: `${API_URL}/me/step-up` },
      { source: "/api/me/step-up/:path*", destination: `${API_URL}/me/step-up/:path*` },
      { source: "/api/me/password/:path*", destination: `${API_URL}/me/password/:path*` },
      // README badge (public SVG)
      { source: "/badge/:file", destination: `${API_URL}/badge/:file` },
      // First test on the demo store (Overview)
      { source: "/api/me/demo", destination: `${API_URL}/me/demo` },
      // Public API (CLI, CI): with an API key, no session cookie needed
      { source: "/api/v1/:path*", destination: `${API_URL}/v1/:path*` },
      // MCP server (Claude Code, Cursor, etc.): with the same API key
      { source: "/api/mcp", destination: `${API_URL}/mcp` },
      // Opening an issue from a test that found a problem (GitHub Issues, Linear, Jira)
      { source: "/api/me/runs/:id/issue", destination: `${API_URL}/me/runs/:id/issue` },
      { source: "/api/runs/:id/video", destination: `${API_URL}/runs/:id/video` },
      {
        source: "/api/runs/:id/repro.spec.ts",
        destination: `${API_URL}/runs/:id/repro.spec.ts`,
      },
      {
        source: "/api/runs/:id/screenshots/:file",
        destination: `${API_URL}/runs/:id/screenshots/:file`,
      },
    ];
  },
};

export default nextConfig;
