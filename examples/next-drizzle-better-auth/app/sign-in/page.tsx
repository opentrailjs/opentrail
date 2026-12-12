import Link from "next/link";
import { signIn } from "@/app/actions";
import { AuthForm } from "@/components/forms";

export default function SignInPage() {
  return (
    <main className="mx-auto max-w-sm space-y-6 px-6 py-24">
      <h1 className="text-2xl font-semibold">Sign in</h1>
      <AuthForm action={signIn} mode="sign-in" />
      <p className="text-sm text-muted-foreground">
        New here?{" "}
        <Link className="underline" href="/sign-up">
          Create an account
        </Link>
      </p>
    </main>
  );
}
