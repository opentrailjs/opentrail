"use server";

import { and, count, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { invoices } from "@/db/schema";
import { db } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { rawDb } from "@/lib/db";
import { asTeamMember } from "@/lib/session";

export type FormState = { error?: string; saved?: boolean } | undefined;

const text = (form: FormData, key: string) => String(form.get(key) ?? "").trim();

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";
}

export async function signUp(_: FormState, form: FormData): Promise<FormState> {
  try {
    await auth.api.signUpEmail({
      body: { name: text(form, "name"), email: text(form, "email"), password: String(form.get("password") ?? "") },
      headers: await headers(),
    });
  } catch (error) {
    return { error: errorMessage(error) };
  }
  redirect("/onboarding");
}

export async function signIn(_: FormState, form: FormData): Promise<FormState> {
  try {
    // A wrong password is recorded as a failed sign-in by the Opentrail plugin.
    await auth.api.signInEmail({
      body: { email: text(form, "email"), password: String(form.get("password") ?? "") },
      headers: await headers(),
    });
  } catch {
    return { error: "Wrong email or password." };
  }
  redirect("/invoices");
}

export async function signOut(): Promise<void> {
  await auth.api.signOut({ headers: await headers() });
  redirect("/sign-in");
}

export async function createTeam(_: FormState, form: FormData): Promise<FormState> {
  const name = text(form, "name");
  if (!name) return { error: "Give your team a name." };
  const slug = `${
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "team"
  }-${crypto.randomUUID().slice(0, 6)}`;
  try {
    // Creating an organization also makes it the session's active one.
    await auth.api.createOrganization({ body: { name, slug }, headers: await headers() });
  } catch (error) {
    return { error: errorMessage(error) };
  }
  redirect("/invoices");
}

function readInvoice(form: FormData) {
  const amount = Number(text(form, "amount"));
  const customer = text(form, "customer");
  if (!customer) return { error: "Enter the customer." } as const;
  if (!Number.isInteger(amount) || amount < 0) return { error: "Enter the amount as a whole number." } as const;
  return { customer, amount } as const;
}

export async function createInvoice(_: FormState, form: FormData): Promise<FormState> {
  const input = readInvoice(form);
  if ("error" in input) return input;
  const id = await asTeamMember(async ({ organizationId }) => {
    const [{ n = 0 } = {}] = await rawDb
      .select({ n: count() })
      .from(invoices)
      .where(eq(invoices.organizationId, organizationId));
    const number = `INV-${String(n + 1).padStart(3, "0")}`;
    // Recorded as invoice.created by withAudit, with the user and team from asTeamMember.
    const [created] = await db
      .insert(invoices)
      .values({ organizationId, number, ...input })
      .returning({ id: invoices.id });
    return created?.id;
  });
  redirect(`/invoices/${id}`);
}

export async function updateInvoice(id: string, _: FormState, form: FormData): Promise<FormState> {
  const input = readInvoice(form);
  if ("error" in input) return input;
  const status = text(form, "status");
  if (status !== "draft" && status !== "sent" && status !== "paid") return { error: "Pick a status." };
  await asTeamMember(async ({ organizationId }) => {
    // Recorded as invoice.updated, with only the fields that changed.
    await db
      .update(invoices)
      .set({ ...input, status, updatedAt: new Date() })
      .where(and(eq(invoices.id, id), eq(invoices.organizationId, organizationId)));
  });
  revalidatePath(`/invoices/${id}`);
  return { saved: true };
}

export async function deleteInvoice(id: string): Promise<void> {
  await asTeamMember(async ({ organizationId }) => {
    await db.delete(invoices).where(and(eq(invoices.id, id), eq(invoices.organizationId, organizationId)));
  });
  redirect("/invoices");
}
