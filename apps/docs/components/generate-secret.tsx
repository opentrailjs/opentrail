"use client";
import { DynamicCodeBlock } from "fumadocs-ui/components/dynamic-codeblock";
import { useState } from "react";

/** 32 random bytes as base64url, the same as `opentrail secret` prints. */
function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The `.env` line for the secret, with a button that fills it in. The secret is made in the browser and sent nowhere. */
export function GenerateSecret() {
  const [secret, setSecret] = useState("");
  return (
    <div className="not-prose my-4">
      <DynamicCodeBlock lang="bash" code={`OPENTRAIL_SECRET=${secret}`} codeblock={{ title: ".env" }} />
      <button
        type="button"
        onClick={() => setSecret(newSecret())}
        className="mt-2 inline-flex items-center rounded-md border border-fd-border bg-fd-secondary px-3 py-1.5 text-sm font-medium transition-colors hover:bg-fd-accent"
      >
        Generate secret
      </button>
    </div>
  );
}
