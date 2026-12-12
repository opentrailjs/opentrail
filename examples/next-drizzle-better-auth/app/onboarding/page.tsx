import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { createTeam } from "@/app/actions";
import { TeamForm } from "@/components/forms";
import { auth } from "@/lib/auth";

export default async function OnboardingPage() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect("/sign-in");
  if (session.session.activeOrganizationId) redirect("/invoices");
  return (
    <main className="mx-auto max-w-sm space-y-6 px-6 py-24">
      <h1 className="text-2xl font-semibold">Name your team</h1>
      <p className="text-sm text-muted-foreground">Invoices and the activity feed belong to a team.</p>
      <TeamForm action={createTeam} />
    </main>
  );
}
