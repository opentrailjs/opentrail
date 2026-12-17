import { AuditLog } from "@/components/feeds";
import { Header } from "@/components/header";
import { requireTeam } from "@/lib/session";

/**
 * The team's audit log. It reads /api/auth/audit, where Better Auth limits
 * every read to the signed-in member's team, so a team never sees another's events.
 */
export default async function ActivityPage() {
  const { user, organizationId } = await requireTeam();
  return (
    <>
      <Header organizationId={organizationId} userName={user.name} />
      <main className="mx-auto max-w-5xl space-y-6 px-6 py-10">
        <h1 className="text-xl font-semibold">Audit log</h1>
        <AuditLog />
      </main>
    </>
  );
}
