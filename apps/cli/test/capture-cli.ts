import { runCli, type CliRuntime } from "../src/main.ts";

type CaptureOptions = Omit<CliRuntime, "argv" | "identity" | "write"> & {
  readonly version?: string;
};

/** Captures writes in both stream order and their original destination. */
export async function captureCli(
  argv: readonly string[],
  { version = "9.8.7", ...options }: CaptureOptions = {},
) {
  const byDestination = { stdout: "", stderr: "" };
  let output = "";
  const exitCode = await runCli({
    ...options,
    argv: ["node", "binny", ...argv],
    identity: { commandName: "binny", version },
    write: async ({ destination, chunk }) => {
      byDestination[destination] += chunk;
      output += chunk;
    },
  });
  return { exitCode, ...byDestination, output };
}
