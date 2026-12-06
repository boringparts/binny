function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function startsWithNameAndBoundary(
  value: string,
  name: string,
  allowWhitespaceBoundary: boolean,
): number | undefined {
  if (name.length === 0) return undefined;
  const boundary = allowWhitespaceBoundary
    ? "(?=$|[\\s:–—-])"
    : "(?=$|\\s*[:–—-])";
  const match = new RegExp(
    `^${escapeRegExp(name)}${boundary}([\\s:–—-]*)/?`,
    "iu",
  ).exec(value);
  if (match === null) return undefined;
  return match[0].length;
}

function stripRepeatedRepositoryPrefix(
  value: string,
  repository: string,
  repo: string,
  allowWhitespaceBoundary: boolean,
): string {
  for (const name of [repository, repo]) {
    const consumed = startsWithNameAndBoundary(
      value,
      name,
      allowWhitespaceBoundary,
    );
    if (consumed !== undefined) {
      return value.slice(consumed).trim();
    }
  }
  return value;
}

function stripRepositoryColonPrefix(
  value: string,
  repository: string,
  repo: string,
): string {
  const match = new RegExp(
    `^(?:${escapeRegExp(repository)}|${escapeRegExp(repo)})\\s*:\\s*`,
    "iu",
  ).exec(value);
  return match === null ? value : value.slice(match[0].length).trim();
}

function stripReleaseTagPrefix(value: string, tagName: string): string {
  const candidates = [
    tagName,
    tagName.replace(/^v/iu, ""),
    `Release ${tagName}`,
    `Release ${tagName.replace(/^v/iu, "")}`,
  ]
    .filter((candidate) => candidate.length > 0)
    .toSorted((left, right) => right.length - left.length);

  for (const candidate of candidates) {
    const consumed = startsWithNameAndBoundary(value, candidate, true);
    if (consumed !== undefined) {
      return value.slice(consumed).trim();
    }
  }
  return value;
}

/**
 * Builds a `github:repo` title that always identifies its repository and drops
 * a description that merely repeats the repository or short name.
 */
export function buildRepoTitle(input: {
  readonly repository: string;
  readonly repo: string;
  readonly description: string | null | undefined;
}): string {
  const repository = collapseWhitespace(input.repository);
  const description = collapseWhitespace(input.description ?? "");
  if (description.length === 0) return repository;
  const stripped = stripRepeatedRepositoryPrefix(
    description,
    repository,
    input.repo,
    false,
  );
  if (
    stripped.length === 0 ||
    stripped.toLowerCase() === repository.toLowerCase() ||
    stripped.toLowerCase() === input.repo.toLowerCase()
  ) {
    return repository;
  }
  return `${repository}: ${stripped}`;
}

/**
 * Builds a `github:release` title with the repository and tag first, removing a
 * release name that only repeats the repository or tag.
 */
export function buildReleaseTitle(input: {
  readonly repository: string;
  readonly repo: string;
  readonly tagName: string;
  readonly releaseName: string | null | undefined;
}): string {
  const repository = collapseWhitespace(input.repository);
  const tagName = collapseWhitespace(input.tagName);
  const prefix = `${repository} ${tagName}`;
  let rest = collapseWhitespace(input.releaseName ?? "");
  if (rest.length === 0) return prefix;

  rest = stripRepeatedRepositoryPrefix(rest, repository, input.repo, true);
  if (
    rest.length === 0 ||
    rest.toLowerCase() === repository.toLowerCase() ||
    rest.toLowerCase() === input.repo.toLowerCase()
  ) {
    return prefix;
  }

  const tagWithoutV = tagName.replace(/^v/iu, "");
  const withoutReleaseWord = rest.replace(/^release\s+/iu, "").trim();
  if (
    withoutReleaseWord.toLowerCase() === tagName.toLowerCase() ||
    withoutReleaseWord.toLowerCase() === tagWithoutV.toLowerCase()
  ) {
    return prefix;
  }

  rest = stripReleaseTagPrefix(rest, tagName);
  if (rest.length === 0) return prefix;
  return `${prefix}: ${rest}`;
}

/** Builds a `github:commit` title from the first message line and short SHA. */
export function buildCommitTitle(input: {
  readonly repository: string;
  readonly sha: string;
  readonly message: string;
}): string {
  const repository = collapseWhitespace(input.repository);
  const shortSha = input.sha.slice(0, 7).toLowerCase();
  const firstLine = collapseWhitespace(
    input.message.split(/\r?\n/u, 1)[0] ?? "",
  );
  const subject = firstLine.length === 0 ? "(no commit message)" : firstLine;
  const stripped = stripRepositoryColonPrefix(
    subject,
    repository,
    input.repository.split("/")[1] ?? input.repository,
  );
  return `${repository}@${shortSha}: ${stripped.length === 0 ? "(no commit message)" : stripped}`;
}

/** Builds a `github:document` title from the repository and source path. */
export function buildDocumentTitle(input: {
  readonly repository: string;
  readonly path: string;
}): string {
  return `${collapseWhitespace(input.repository)} (${collapseWhitespace(input.path)})`;
}
