/**
 * Team data (Server Components only): the selected team, the user's teams and the selected role's
 * permissions. Permissions are only for the UI (showing/hiding buttons); the real check
 * happens in the api.
 */
import { apiGet } from "@/lib/api";
import type { MembersView, TeamPermissions, TeamsView } from "@/lib/team-format";

export * from "@/lib/team-format";

/** No permissions at all (if the api is unreachable the UI opens in its most restricted form). */
const NONE: TeamPermissions = {
  manageSpending: false,
  modelKey: false,
  deleteTeam: false,
  renameTeam: false,
  changeRoles: false,
  linkInstallation: false,
  changeApprovalPolicy: false,
  changeSecurityPolicy: false,
  invite: false,
  removeMembers: false,
  projectSettings: false,
  invitableRoles: [],
};

export async function getTeams(): Promise<TeamsView | null> {
  return apiGet<TeamsView>("/me/teams");
}

/** The selected role's permissions; all off if they can't be read. */
export async function getPermissions(): Promise<TeamPermissions> {
  return (await getTeams())?.permissions ?? NONE;
}

export async function getMembers(): Promise<MembersView | null> {
  return apiGet<MembersView>("/me/team/members");
}
