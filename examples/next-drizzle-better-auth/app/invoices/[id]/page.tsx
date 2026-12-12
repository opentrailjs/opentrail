import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { deleteInvoice, updateInvoice } from "@/app/actions";
import { InvoiceHistory } from "@/components/feeds";
import { EditInvoiceForm } from "@/components/forms";
import { Header } from "@/components/header";
import { invoices } from "@/db/schema";
import { rawDb } from "@/lib/db";
import { requireTeam } from "@/lib/session";

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, organizationId } = await requireTeam();
  const [invoice] = await rawDb
    .select()
    .from(invoices)
    .where(and(eq(invoices.id, id), eq(invoices.organizationId, organizationId)));
  if (!invoice) notFound();

  return (
    <>
      <Header organizationId={organizationId} userName={user.name} />
      <main className="mx-auto grid max-w-5xl gap-10 px-6 py-10 lg:grid-cols-[1fr_20rem]">
        <section className="space-y-6">
          <Link href="/invoices" className="text-sm text-muted-foreground underline">
            All invoices
          </Link>
          <h1 className="text-xl font-semibold">Invoice {invoice.number}</h1>
          <EditInvoiceForm action={updateInvoice.bind(null, invoice.id)} invoice={invoice} />
          <form action={deleteInvoice.bind(null, invoice.id)}>
            <button type="submit" className="text-sm text-destructive underline">
              Delete invoice
            </button>
          </form>
        </section>
        <aside className="space-y-4" aria-labelledby="history">
          <h2 id="history" className="font-semibold">
            History
          </h2>
          {/* A new key after each save loads the feed again. */}
          <InvoiceHistory key={invoice.updatedAt.getTime()} invoiceId={invoice.id} />
        </aside>
      </main>
    </>
  );
}
