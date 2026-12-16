/**
 * Keeps secret values out of request logs.
 *
 * Fastify logs every request's URL. Some URLs carry a single-use but valid key: the password reset
 * link (/api/auth/reset-password/<token>), email verification (?token=), team invitations
 * (/invitations/<token>) and the GitHub OAuth return (?code=, ?state=). Someone with log access could
 * take over an account or accept an invitation with them; the values become [redacted].
 */
const SECRET_PATH = /^(\/api\/auth\/reset-password\/|\/invitations\/)[^/?#]+/;
const SECRET_PARAMS = new Set(["token", "code", "state", "callbackurl"]);

export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  const path = (q === -1 ? url : url.slice(0, q)).replace(SECRET_PATH, "$1[redacted]");
  if (q === -1) return path;
  const params = url
    .slice(q + 1)
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      const key = eq === -1 ? pair : pair.slice(0, eq);
      let name = key;
      try {
        name = decodeURIComponent(key);
      } catch {
        // broken encoding: compare the name as is
      }
      return eq !== -1 && SECRET_PARAMS.has(name.toLowerCase()) ? `${key}=[redacted]` : pair;
    });
  return `${path}?${params.join("&")}`;
}
