import { describe, expectTypeOf, it } from "vitest";
import { defineActions } from "../../src/actions";
import { memoryAdapter } from "../../src/adapters/memory";
import { opentrail } from "../../src/opentrail";
import type { AuditEvent } from "../../src/types";

const actions = defineActions({
  "invoice.updated": { target: "invoice" },
  "user.signed_in": {},
});

const audit = opentrail({ database: memoryAdapter(), actions });
const strict = opentrail({ database: memoryAdapter(), actions, strictActions: true });

describe("types", () => {
  it("types declared actions and their targets", () => {
    // Compile-time only: these functions are never called.
    const _check = async () => {
      const e = await audit.log({ action: "invoice.updated", target: { type: "invoice", id: "1" } });
      expectTypeOf(e).toEqualTypeOf<AuditEvent<"invoice.updated"> | null>();

      // @ts-expect-error wrong target type for a declared action
      await audit.log({ action: "invoice.updated", target: { type: "user", id: "1" } });

      // @ts-expect-error declared target is required
      await audit.log({ action: "invoice.updated" });

      // Undeclared actions still work without strictActions.
      await audit.log({ action: "report.generated", target: { type: "anything", id: "1" } });
    };
    expectTypeOf(_check).toBeFunction();
  });

  it("rejects undeclared actions with strictActions", () => {
    const _check = async () => {
      await strict.log({ action: "user.signed_in" });
      // @ts-expect-error not declared
      await strict.log({ action: "report.generated" });
    };
    expectTypeOf(_check).toBeFunction();
  });

  it("exposes event and action types through $Infer", () => {
    type Action = typeof strict.$Infer.Action;
    expectTypeOf<Action>().toEqualTypeOf<"invoice.updated" | "user.signed_in">();
    expectTypeOf<typeof strict.$Infer.Event>().toEqualTypeOf<AuditEvent<Action>>();
  });
});
