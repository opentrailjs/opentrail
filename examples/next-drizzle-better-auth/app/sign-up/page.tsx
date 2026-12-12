import Link from "next/link";
import { signUp } from "@/app/actions";
import { AuthForm } from "@/components/forms";

export default function SignUpPage() {
  return (
    <main className="mx-auto max-w-sm space-y-6 px-6 py-24">
      <h1 className="text-2xl font-semibold">Create an account</h1>
      <AuthForm action={signUp} mode="sign-up" />
      <p className="text-sm text-muted-foreground">
        Have an account?{" "}
        <Link className="underline" href="/sign-in">
          Sign in
        </Link>
      </p>
    </main>
  );
}
