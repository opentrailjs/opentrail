import { eq } from "drizzle-orm";
import Link from "next/link";
import { signOut } from "@/app/actions";
import { organization } from "@/db/schema";
import { rawDb } from "@/lib/db";

export async function Header({ organizationId, userName }: { organizationId: string; userName: string }) {
  const [team] = await rawDb
    .select({ name: organization.name })
    .from(organization)
    .where(eq(organization.id, organizationId));
  return (
    <header className="border-b border-border">
      <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
        <nav className="flex items-center gap-4">
          <Link href="/invoices" className="font-semibold">
            {team?.name ?? "Your team"} · Invoices
          </Link>
          <Link href="/activity" className="text-sm text-muted-foreground hover:text-foreground">
            Audit log
          </Link>
        </nav>
        <form action={signOut} className="flex items-center gap-3 text-sm">
          <span className="text-muted-foreground">{userName}</span>
          <button type="submit" className="button-outline">
            Sign out
          </button>
        </form>
      </div>
    </header>
  );
}
