import {
  runtimeConfigurationValidationInputSchema,
  runtimeConfigurationValidationPath,
  runtimeConfigurationValidationResultSchema,
  runtimeControlUrlSchema,
  type BinError,
  type JsonObject,
  type SourceAdapterManifest,
} from "@binny/contracts";

export type RuntimeConfigurationValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly kind: "invalid"; readonly error: BinError }
  | {
      readonly ok: false;
      readonly kind: "unavailable";
      readonly error: BinError;
    };

/** Asks the current runtime to perform the adapter's full native configuration parsing. */
export async function validateConfigurationAtRuntime(
  controlUrl: string,
  sourceAdapter: SourceAdapterManifest,
  config: JsonObject,
): Promise<RuntimeConfigurationValidation> {
  const checkedUrl = runtimeControlUrlSchema.safeParse(controlUrl);
  if (!checkedUrl.success) {
    return unavailable("The runtime did not provide a usable control address.");
  }

  const checkedInput = runtimeConfigurationValidationInputSchema.safeParse({
    sourceAdapterId: sourceAdapter.id,
    sourceAdapterVersion: sourceAdapter.version,
    config,
  });
  if (!checkedInput.success) {
    return {
      ok: false,
      kind: "invalid",
      error: {
        code: "invalid_configuration",
        message:
          checkedInput.error.issues[0]?.message ??
          "The configuration has an invalid format.",
        path: ["config"],
      },
    };
  }

  const validationUrl = new URL(
    runtimeConfigurationValidationPath,
    checkedUrl.data,
  ).toString();

  try {
    const response = await fetch(validationUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(checkedInput.data),
      signal: AbortSignal.timeout(5_000),
    });
    const result = runtimeConfigurationValidationResultSchema.safeParse(
      await response.json(),
    );
    if (!result.success) {
      return unavailable(
        `The runtime at ${validationUrl} returned an unrecognized native configuration validation result.`,
      );
    }
    if (result.data.valid) return { ok: true };
    if (result.data.error.code === "source_adapter_version_mismatch") {
      return unavailable(result.data.error.message);
    }
    return {
      ok: false,
      kind: "invalid",
      error: {
        code: "invalid_configuration",
        message: result.data.error.message,
        ...(result.data.error.path === undefined
          ? { path: ["config"] }
          : { path: ["config", ...result.data.error.path] }),
      },
    };
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    return unavailable(
      `Unable to connect to the current runtime at ${validationUrl} to validate persistent configuration${detail}.`,
    );
  }
}

function unavailable(message: string): RuntimeConfigurationValidation {
  return {
    ok: false,
    kind: "unavailable",
    error: {
      code: "runtime_configuration_validation_unavailable",
      message,
      path: ["config"],
    },
  };
}
