import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { headersContext } from "opentrail";
import { audit } from "./audit.ts";
import { auth } from "./auth.ts";

/** The signed-in user and their team, or a redirect to sign in or to create a team. */
export async function requireTeam() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");
  const organizationId = session.session.activeOrganizationId;
  if (!organizationId) redirect("/onboarding");
  return { user: session.user, organizationId };
}

/**
 * Runs a server action as the signed-in user. Every event logged inside, by
 * hand or by `withAudit`, gets the user, the team, the IP and the user agent.
 * Server actions have no `Request`, so this does what `withOpentrail` does for
 * route handlers.
 */
export async function asTeamMember<T>(fn: (team: Awaited<ReturnType<typeof requireTeam>>) => Promise<T>): Promise<T> {
  const team = await requireTeam();
  return audit.withContext(
    {
      ...headersContext(await headers()),
      actor: { type: "user", id: team.user.id, name: team.user.name },
      organizationId: team.organizationId,
      source: "app",
    },
    () => fn(team),
  );
}
