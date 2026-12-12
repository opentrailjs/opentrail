import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { createInvoice } from "@/app/actions";
import { TeamActivity } from "@/components/feeds";
import { NewInvoiceForm } from "@/components/forms";
import { Header } from "@/components/header";
import { invoices } from "@/db/schema";
import { rawDb } from "@/lib/db";
import { requireTeam } from "@/lib/session";

export default async function InvoicesPage() {
  const { user, organizationId } = await requireTeam();
  const rows = await rawDb
    .select()
    .from(invoices)
    .where(eq(invoices.organizationId, organizationId))
    .orderBy(desc(invoices.createdAt));

  return (
    <>
      <Header organizationId={organizationId} userName={user.name} />
      <main className="mx-auto grid max-w-5xl gap-10 px-6 py-10 lg:grid-cols-[1fr_20rem]">
        <section className="space-y-6">
          <h1 className="text-xl font-semibold">Invoices</h1>
          <NewInvoiceForm action={createInvoice} />
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No invoices yet.</p>
          ) : (
            <table className="w-full text-sm">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-2 font-medium">Number</th>
                  <th className="py-2 font-medium">Customer</th>
                  <th className="py-2 font-medium">Status</th>
                  <th className="py-2 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((invoice) => (
                  <tr key={invoice.id} className="border-t border-border">
                    <td className="py-2">
                      <Link className="font-medium underline" href={`/invoices/${invoice.id}`}>
                        {invoice.number}
                      </Link>
                    </td>
                    <td className="py-2">{invoice.customer}</td>
                    <td className="py-2 capitalize">{invoice.status}</td>
                    <td className="py-2 text-right tabular-nums">{invoice.amount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
        <aside className="space-y-4" aria-labelledby="team-activity">
          <h2 id="team-activity" className="font-semibold">
            Team activity
          </h2>
          <TeamActivity key={rows.map((r) => r.updatedAt.getTime()).join(",")} />
        </aside>
      </main>
    </>
  );
}
