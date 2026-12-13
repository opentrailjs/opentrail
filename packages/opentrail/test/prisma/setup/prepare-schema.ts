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

/**
 * Plugin columns and the checkpoint table for the checkpoint tests: what
 * `opentrailSchema()` returns for test/prisma/checkpoint.test.ts. That test checks the two match.
 */
export const PROOF_SCHEMA: OpentrailSchema = {
  fields: { region: { type: "string" }, reviewedAt: { type: "date" } },
  tables: {
    proof_checkpoint: {
      primaryKey: "id",
      fields: {
        id: { type: "string", required: true },
        seq: { type: "number", required: true },
        afterId: { type: "string" },
        toId: { type: "string", required: true },
        count: { type: "number", required: true },
        root: { type: "string", required: true },
        digests: { type: "json", required: true },
        previousHash: { type: "string" },
        hash: { type: "string", required: true },
        signature: { type: "string", required: true },
        version: { type: "number", required: true },
        createdAt: { type: "date", required: true },
      },
    },
  },
};
