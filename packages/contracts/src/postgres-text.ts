import * as z from "zod";

/** PostgreSQL UTF-8 text accepts well-formed Unicode except U+0000. */
export const postgresTextMessage =
  "Text must not contain NUL characters or unpaired Unicode surrogates.";

// Use Unicode mode to treat valid surrogate pairs as one code point. The native JSON Schema projection reuses this pattern.
const postgresTextPattern = new RegExp(
  "^[^" + "\\u0000" + "\\uD800-\\uDFFF" + "]*$",
  "u",
);

export const postgresTextSchema = z
  .string()
  .regex(postgresTextPattern, postgresTextMessage);

const jsonSchemaProjections = new WeakMap<object, z.ZodType>();

/**
 * Registers the matching Zod JSON Schema projection for a custom runtime validator.
 * Register both the base and refined schemas because Zod preserves the refined schema's parent node.
 */
export function registerPostgresJsonSchemaProjection(
  base: z.ZodType,
  checked: z.ZodType,
  projection: z.ZodType,
): void {
  jsonSchemaProjections.set(base, projection);
  jsonSchemaProjections.set(checked, projection);
}

const postgresJsonSchemaUnrepresentable: z.core.UnrepresentableHandler = ({
  zodSchema,
}) => {
  const projection = jsonSchemaProjections.get(zodSchema);
  return projection === undefined ? "throw" : z.toJSONSchema(projection);
};

/** Attaches Zod's native Standard Schema projection to a root contract containing registered custom JSON nodes. */
export function withPostgresJsonSchemaProjection<T extends z.ZodType>(
  schema: T,
): T {
  const standard = schema["~standard"];
  schema["~standard"] = {
    ...standard,
    jsonSchema: {
      input: (options) =>
        standard.jsonSchema.input({
          ...options,
          libraryOptions: {
            ...options.libraryOptions,
            unrepresentable: postgresJsonSchemaUnrepresentable,
          },
        }),
      output: (options) =>
        standard.jsonSchema.output({
          ...options,
          libraryOptions: {
            ...options.libraryOptions,
            unrepresentable: postgresJsonSchemaUnrepresentable,
          },
        }),
    },
  };
  return schema;
}

/** Projects a contract with Zod's native rules and handles registered custom JSON nodes. */
export function toPostgresJsonSchema(
  schema: z.ZodType,
  io: "input" | "output" = "input",
): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    io,
    unrepresentable: postgresJsonSchemaUnrepresentable,
  });
}

export function addPostgresTextIssue(
  value: string,
  context: z.RefinementCtx,
  path: readonly (string | number)[],
): void {
  if (!postgresTextPattern.test(value)) {
    context.addIssue({
      code: "custom",
      path: [...path],
      message: postgresTextMessage,
    });
  }
}

/** Checks JSONB keys and values recursively without normalizing the data. */
export function validatePostgresJsonText(
  value: unknown,
  context: z.RefinementCtx,
  path: readonly (string | number)[] = [],
  ancestors: WeakSet<object> = new WeakSet<object>(),
): void {
  if (typeof value === "string") {
    addPostgresTextIssue(value, context, path);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  if (ancestors.has(value)) return;

  ancestors.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      validatePostgresJsonText(
        value[index],
        context,
        [...path, index],
        ancestors,
      );
    }
  } else {
    for (const [key, nestedValue] of Object.entries(value)) {
      addPostgresTextIssue(key, context, [...path, key]);
      validatePostgresJsonText(nestedValue, context, [...path, key], ancestors);
    }
  }
  ancestors.delete(value);
}
