import { postgresTextSchema } from "./postgres-text.ts";

/** Stable identifier schema shared by bin configuration and extension contracts. */
export const binDefinitionIdSchema = postgresTextSchema
  .min(1, "Bin definition ID must not be empty.")
  .max(128, "Bin definition ID must not exceed 128 characters.");
