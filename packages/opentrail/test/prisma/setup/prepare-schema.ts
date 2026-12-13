import type { OpentrailSchema } from "../../../src/types.ts";

/**
 * Plugin columns and tables for the delivery tests: what `opentrailSchema()` returns
 * for the plugins in test/prisma/delivery.test.ts. That test checks the two match.
 * No runtime imports: prepare.ts loads this with plain Node.
 */
export const OUTBOX_SCHEMA: OpentrailSchema = {
  fields: { region: { type: "string", required: true, index: true }, reviewedAt: { type: "date" } },
  tables: {
    outbox_delivery: {
      primaryKey: "sinkId",
      fields: {
        sinkId: { type: "string", required: true },
        position: { type: "string" },
        recent: { type: "json", required: true },
        attempts: { type: "number", required: true },
        nextAttemptAt: { type: "date" },
        lastError: { type: "string" },
        updatedAt: { type: "date", required: true },
      },
    },
  },
};
