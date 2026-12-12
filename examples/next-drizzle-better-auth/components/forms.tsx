"use client";

import { useActionState } from "react";
import type { FormState } from "@/app/actions";

type Action = (state: FormState, form: FormData) => Promise<FormState>;

function ErrorText({ state }: { state: FormState }) {
  return state?.error ? (
    <p role="alert" className="text-sm text-destructive">
      {state.error}
    </p>
  ) : null;
}

export function AuthForm({ action, mode }: { action: Action; mode: "sign-in" | "sign-up" }) {
  const [state, formAction, pending] = useActionState(action, undefined);
  return (
    <form action={formAction} className="space-y-4">
      {mode === "sign-up" && (
        <label className="label">
          <span>Name</span>
          <input className="input" name="name" required autoComplete="name" />
        </label>
      )}
      <label className="label">
        <span>Email</span>
        <input className="input" name="email" type="email" required autoComplete="email" />
      </label>
      <label className="label">
        <span>Password</span>
        <input
          className="input"
          name="password"
          type="password"
          required
          minLength={8}
          autoComplete={mode === "sign-up" ? "new-password" : "current-password"}
        />
      </label>
      <ErrorText state={state} />
      <button type="submit" className="button w-full" disabled={pending}>
        {mode === "sign-up" ? "Create account" : "Sign in"}
      </button>
    </form>
  );
}

export function TeamForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, undefined);
  return (
    <form action={formAction} className="space-y-4">
      <label className="label">
        <span>Team name</span>
        <input className="input" name="name" required placeholder="Orbit" />
      </label>
      <ErrorText state={state} />
      <button type="submit" className="button w-full" disabled={pending}>
        Create team
      </button>
    </form>
  );
}

export function NewInvoiceForm({ action }: { action: Action }) {
  const [state, formAction, pending] = useActionState(action, undefined);
  return (
    <form action={formAction} className="grid gap-3 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
      <label className="label">
        <span>Customer</span>
        <input className="input" name="customer" required placeholder="Selam PLC" />
      </label>
      <label className="label">
        <span>Amount</span>
        <input className="input" name="amount" type="number" min={0} step={1} required />
      </label>
      <button type="submit" className="button" disabled={pending}>
        New invoice
      </button>
      <div className="sm:col-span-3">
        <ErrorText state={state} />
      </div>
    </form>
  );
}

export function EditInvoiceForm({
  action,
  invoice,
}: {
  action: Action;
  invoice: { customer: string; amount: number; status: string };
}) {
  const [state, formAction, pending] = useActionState(action, undefined);
  return (
    <form action={formAction} className="space-y-4">
      <label className="label">
        <span>Customer</span>
        <input className="input" name="customer" required defaultValue={invoice.customer} />
      </label>
      <label className="label">
        <span>Amount</span>
        <input className="input" name="amount" type="number" min={0} step={1} required defaultValue={invoice.amount} />
      </label>
      <label className="label">
        <span>Status</span>
        <select className="input" name="status" defaultValue={invoice.status}>
          <option value="draft">Draft</option>
          <option value="sent">Sent</option>
          <option value="paid">Paid</option>
        </select>
      </label>
      <ErrorText state={state} />
      <div className="flex items-center gap-3">
        <button type="submit" className="button" disabled={pending}>
          Save
        </button>
        {state?.saved && !pending && <span className="text-sm text-muted-foreground">Saved</span>}
      </div>
    </form>
  );
}
