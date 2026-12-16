/**
 * Team actions (client): picking a team and creating one. The page reloads when the selected team
 * changes, since projects, tests and usage all depend on it.
 */

/** Selects the team and goes to `next`; returns false on failure (the page stays). */
export async function activateTeam(id: string, next: string): Promise<boolean> {
  const res = await fetch(`/api/me/teams/${encodeURIComponent(id)}/activate`, {
    method: "POST",
    credentials: "include",
  }).catch(() => null);
  if (!res?.ok) return false;
  window.location.assign(next);
  return true;
}

const ERRORS: Record<string, string> = {
  validation: "Check the name (up to 80 characters) and description (up to 280).",
  logo_type: "Use a PNG, JPEG or WebP image.",
  logo_size: "That logo is too large. Try a smaller image.",
  forbidden_role: "Only the team owner can change this.",
};

/** Sends a request; returns the text to show the user on failure. */
async function send(path: string, method: string, body?: unknown): Promise<string | null> {
  try {
    const res = await fetch(`/api${path}`, {
      method,
      credentials: "include",
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return null;
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    return ERRORS[data.error ?? ""] ?? "Something went wrong. Try again.";
  } catch {
    return "Couldn't reach Detectline. Check your connection and try again.";
  }
}

/**
 * Creates a team (the api selects it); a chosen logo is then uploaded to the new team. If the logo
 * upload fails, the team is still created (the logo can be added from the Team page later).
 */
export async function createTeam(
  name: string,
  description: string,
  logo: string | null,
): Promise<string | null> {
  const err = await send("/me/teams", "POST", { name, description });
  if (err) return err;
  if (logo) await send("/me/team/logo", "PUT", { dataUrl: logo });
  return null;
}

/** The selected team's name and description. */
export const updateTeam = (name: string, description: string) =>
  send("/me/team", "PATCH", { name, description });

/** The selected team's logo: uploads a data URL or removes it with null. */
export const setTeamLogo = (dataUrl: string | null) =>
  dataUrl ? send("/me/team/logo", "PUT", { dataUrl }) : send("/me/team/logo", "DELETE");
