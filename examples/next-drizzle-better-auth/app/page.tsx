import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";

export default async function Home() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (session) redirect("/invoices");
  return (
    <main className="mx-auto max-w-md space-y-6 px-6 py-24 text-center">
      <h1 className="text-2xl font-semibold">Invoices</h1>
      <p className="text-muted-foreground">
        A small Next.js app with Better Auth and Drizzle. Opentrail records every sign-in and every change to an
        invoice, and shows them in an activity feed.
      </p>
      <div className="flex justify-center gap-3">
        <Link className="button" href="/sign-up">
          Create an account
        </Link>
        <Link className="button-outline" href="/sign-in">
          Sign in
        </Link>
      </div>
    </main>
  );
}
