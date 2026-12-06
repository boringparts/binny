import type { GitHubClient } from "./client.ts";

/** Splits a canonical `owner/repo` value into its two path segments. */
export function splitRepository(repository: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const [owner, repo] = repository.split("/");
  return { owner: owner!, repo: repo! };
}

/** Reads repository metadata, returning undefined when GitHub reports 404. */
export async function fetchRepositoryDetails(
  client: GitHubClient,
  repository: string,
  stage = "reading-repository",
): Promise<Record<string, unknown> | undefined> {
  const { owner, repo } = splitRepository(repository);
  const response = await client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { stage, allowStatuses: [404] },
  );
  if (response.status === 404) return undefined;
  if (typeof response.data !== "object" || response.data === null) {
    throw new Error("GitHub returned an unexpected repository record.");
  }
  return response.data as Record<string, unknown>;
}

/** Resolves an explicit branch or the repository's current default branch. */
export async function resolveRepositoryBranch(
  client: GitHubClient,
  repository: string,
  branch: string | null,
): Promise<string | undefined> {
  if (branch !== null) return branch;
  const details = await fetchRepositoryDetails(client, repository);
  const value = details?.default_branch;
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

/** Recovers the real-case owner/repo from a GitHub HTML URL. */
export function repositoryFromHtmlUrl(
  htmlUrl: string | undefined,
  fallback: string,
): string {
  if (htmlUrl === undefined) return fallback;
  try {
    const segments = new URL(htmlUrl).pathname
      .split("/")
      .filter(Boolean)
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
    if (segments.length >= 2) return `${segments[0]!}/${segments[1]!}`;
  } catch {
    // Fall back to the configured repository when html_url is not a URL.
  }
  return fallback;
}

/** Encodes a repository-relative path one segment at a time. */
export function encodeRepositoryPath(value: string): string {
  return value
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
