"use client";

/**
 * Browser-side auth client: sign-up, sign-in, sign-out and session info.
 * Requests go to the site's own /api/auth and Next.js forwards them to the api.
 */
import { createAuthClient } from "better-auth/react";
import { twoFactorClient } from "better-auth/client/plugins";

// twoFactorClient: two-step verification endpoints (authClient.twoFactor.*). When sign-in needs a
// code, AuthForm redirects itself (to keep the page to return to)
export const authClient = createAuthClient({ plugins: [twoFactorClient()] });
