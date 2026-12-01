import { postgresTextSchema } from "./postgres-text.ts";

/** Stable identifier schema shared by bin configuration and extension contracts. */
export const sourceAdapterIdSchema = postgresTextSchema
  .min(1, "Source adapter ID must not be empty.")
  .max(128, "Source adapter ID must not exceed 128 characters.");
