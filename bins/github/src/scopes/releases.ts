import { createHash } from "node:crypto";

import * as z from "zod";

import type { GitHubBinContext, GitHubExtensions } from "../bin.ts";
import type { GitHubClient } from "../client.ts";
import type { GitHubBinConfig } from "../config.ts";
import { parseGitHubReleaseUrl, parseRepositoryText } from "../config.ts";
import { prepareGitHubMarkdown, uploadGitHubMedia } from "../markdown-media.ts";
import type { CollectionProblem, UnconfirmedGap } from "../problems.ts";
import { hasScopeFailure, problemFromError } from "../problems.ts";
import type { GitHubPersistentState } from "../state.ts";
import { saveGitHubState } from "../state.ts";
import { instantSourceTime } from "../time.ts";
import { buildReleaseTitle } from "../titles.ts";

const releaseAssetSchema = z.object({
  id: z.number().int(),
  name: z.string(),
  label: z.string().nullable(),
  content_type: z.string().nullable(),
  size: z.number().int().nonnegative(),
  download_count: z.number().int().nonnegative().default(0),
  browser_download_url: z.string(),
});

const releaseSchema = z.object({
  id: z.number().int().positive(),
  tag_name: z.string().min(1),
  name: z.string().nullable(),
  body: z.string().nullable().optional(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  html_url: z.string(),
  author: z
    .object({
      login: z.string(),
    })
    .nullable()
    .optional(),
  assets: z.array(releaseAssetSchema).default([]),
});

type GitHubRelease = z.output<typeof releaseSchema>;
type ReleaseAsset = z.output<typeof releaseAssetSchema>;

export type ReleaseCollectParams = {
  readonly repositories?: readonly string[] | undefined;
  readonly perRepositoryLimit?: number | undefined;
  readonly tags?:
    | readonly {
        readonly repository: string;
        readonly tag: string;
      }[]
    | undefined;
  readonly urls?: readonly string[] | undefined;
};

type ReleaseCollectionInput = {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly state: GitHubPersistentState;
  readonly problems: CollectionProblem[];
  readonly completedScopes: string[];
  readonly initializedScopes: string[];
};

function splitRepository(repository: string): {
  readonly owner: string;
  readonly repo: string;
} {
  const [owner, repo] = repository.split("/");
  return { owner: owner!, repo: repo! };
}

function repositoryFromRelease(
  release: GitHubRelease,
  fallback: string,
): string {
  try {
    const segments = new URL(release.html_url).pathname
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

function releaseFingerprint(release: GitHubRelease): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        id: release.id,
        tagName: release.tag_name,
        name: release.name,
        body: release.body ?? "",
        draft: release.draft,
        prerelease: release.prerelease,
        publishedAt: release.published_at ?? null,
        createdAt: release.created_at ?? null,
        htmlUrl: release.html_url,
        assets: release.assets.map((asset) => ({
          id: asset.id,
          name: asset.name,
          label: asset.label,
          contentType: asset.content_type,
          size: asset.size,
        })),
      }),
    )
    .digest("hex");
}

function selectReleases(
  releases: readonly GitHubRelease[],
  includePrereleases: boolean,
): GitHubRelease[] {
  return releases.filter(
    (release) => !release.draft && (includePrereleases || !release.prerelease),
  );
}

async function fetchReleasePage(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly page: number;
  readonly perPage: number;
}): Promise<GitHubRelease[]> {
  const { owner, repo } = splitRepository(input.repository);
  const response = await input.client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${String(input.perPage)}&page=${String(input.page)}`,
    { stage: "reading-releases" },
  );
  const parsed = z.array(releaseSchema).safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected release list.");
  }
  return parsed.data;
}

async function fetchReleaseByTag(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly tag: string;
}): Promise<GitHubRelease | undefined> {
  const { owner, repo } = splitRepository(input.repository);
  const response = await input.client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/tags/${encodeURIComponent(input.tag)}`,
    { stage: "reading-release", allowStatuses: [404] },
  );
  if (response.status === 404) return undefined;
  const parsed = releaseSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected release record.");
  }
  return parsed.data;
}

function releaseExtensions(
  release: GitHubRelease,
  repository: string,
): GitHubExtensions {
  const { owner, repo } = splitRepository(repository);
  return {
    recordType: "release",
    repository,
    owner,
    repo,
    htmlUrl: release.html_url,
    tagName: release.tag_name,
    prerelease: release.prerelease,
    releaseMeta: {
      releaseId: release.id,
      authorLogin: release.author?.login ?? null,
      draft: release.draft,
      assets: release.assets.map((asset: ReleaseAsset) => ({
        id: asset.id,
        name: asset.name,
        label: asset.label,
        contentType: asset.content_type,
        size: asset.size,
        downloadCount: asset.download_count,
        browserDownloadUrl: asset.browser_download_url,
      })),
    },
  };
}

async function submitRelease(input: {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly release: GitHubRelease;
  readonly repository: string;
  readonly problems: CollectionProblem[];
}): Promise<"complete" | "partial"> {
  const { context, client, release, repository } = input;
  const canonicalRepository = repositoryFromRelease(release, repository);
  const { owner, repo } = splitRepository(canonicalRepository);
  const title = buildReleaseTitle({
    repository: canonicalRepository,
    repo,
    tagName: release.tag_name,
    releaseName: release.name,
  });
  const cleanResult = prepareGitHubMarkdown({
    markdown: release.body ?? "",
    config: input.config,
    owner,
    repo,
    ref: release.tag_name,
  });
  const media = await uploadGitHubMedia(context, client, cleanResult);
  const scope = `releases:${repository}`;
  for (const problem of media.problems) {
    input.problems.push({
      scope,
      message: client.sanitize(
        `Release ${release.tag_name}: ${problem.message}`,
      ),
      stage: problem.stage,
      ...(problem.target === undefined ? {} : { target: problem.target }),
      path: ["releases", repository, String(release.id)],
    });
  }

  const renderedMarkdown = cleanResult.renderArchiveBody(
    media.uploaded,
  ).markdown;
  const cleanedText = cleanResult.text.trim();
  const searchText = [title, cleanedText]
    .filter((value) => value.length > 0)
    .join("\n");
  const body =
    renderedMarkdown.length === 0 && cleanedText.length === 0
      ? undefined
      : {
          ...(renderedMarkdown.length === 0
            ? {}
            : { markdown: renderedMarkdown }),
          ...(cleanedText.length === 0 ? {} : { text: cleanedText }),
          ...(searchText.length === 0 ? {} : { searchText }),
        };

  await context.archive.submit({
    items: [
      {
        sourceKey: {
          namespace: "github:release",
          key: `${canonicalRepository.toLowerCase()}#${String(release.id)}`,
        },
        sourceRef: release.html_url,
        title,
        sourcePublishedAt: instantSourceTime(
          release.published_at ?? release.created_at,
        ),
        sourceModifiedAt: instantSourceTime(
          release.published_at ?? release.created_at,
        ),
        extensions: releaseExtensions(release, canonicalRepository),
        ...(body === undefined ? {} : { body }),
        ...(media.resources.length === 0
          ? {}
          : { resources: [...media.resources] }),
        capture: {
          scope: {
            recordType: "release",
            repository: canonicalRepository,
            releaseId: release.id,
            tagName: release.tag_name,
            assetCount: release.assets.length,
            archivedMediaCount: media.uploaded.size,
          },
          completeness: media.hasMediaFailures ? "partial" : "complete",
          missing: [...media.missing],
        },
      },
    ],
  });
  return media.hasMediaFailures ? "partial" : "complete";
}

function releaseRecordInput(release: GitHubRelease): {
  readonly fingerprint: string;
  readonly completeness: "complete" | "partial";
} {
  return { fingerprint: releaseFingerprint(release), completeness: "complete" };
}

async function submitCandidate(input: {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly state: GitHubPersistentState;
  readonly release: GitHubRelease;
  readonly repository: string;
  readonly problems: CollectionProblem[];
  readonly scopeState: GitHubPersistentState["releases"][string];
}): Promise<{ readonly archived: boolean; readonly completed: boolean }> {
  try {
    const completeness = await submitRelease({
      context: input.context,
      config: input.config,
      client: input.client,
      release: input.release,
      repository: input.repository,
      problems: input.problems,
    });
    input.scopeState.knownReleases[String(input.release.id)] = {
      fingerprint: releaseFingerprint(input.release),
      completeness,
    };
    await saveGitHubState(input.context, input.state);
    return { archived: true, completed: completeness === "complete" };
  } catch (error) {
    if (input.context.signal.aborted)
      throw input.context.signal.reason ?? error;
    input.problems.push(
      problemFromError({
        scope: `releases:${input.repository}`,
        stage: "archiving-release",
        target: input.release.html_url,
        error,
        sanitize: (message) => input.client.sanitize(message),
      }),
    );
    return { archived: false, completed: false };
  }
}

async function syncRepositoryReleases(
  input: ReleaseCollectionInput,
  repository: string,
  includePrereleases: boolean,
): Promise<{
  readonly archivedCount: number;
  readonly unconfirmedGaps: readonly UnconfirmedGap[];
}> {
  const { context, client, state, problems } = input;
  const scope = `releases:${repository}`;
  const stateKey = repository.toLowerCase();
  const existing = state.releases[stateKey];
  const initial = existing === undefined || !existing.baselineEstablished;

  if (initial) {
    let page: GitHubRelease[];
    try {
      page = await fetchReleasePage({
        client,
        repository,
        page: 1,
        perPage: input.config.perPage,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-releases",
          target: client.apiUrl(`repos/${repository}/releases`),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      return { archivedCount: 0, unconfirmedGaps: [] };
    }
    const selected = selectReleases(page, includePrereleases);
    const knownReleases: GitHubPersistentState["releases"][string]["knownReleases"] =
      {};
    for (const release of selected) {
      knownReleases[String(release.id)] = releaseRecordInput(release);
    }
    state.releases[stateKey] = {
      initializedAt: context.referenceTime,
      baselineEstablished: true,
      anchorReleaseId: selected.at(-1)?.id ?? null,
      knownReleases,
    };
    await saveGitHubState(context, state);
    input.completedScopes.push(scope);
    input.initializedScopes.push(scope);
    return { archivedCount: 0, unconfirmedGaps: [] };
  }

  const scopeState = existing;
  const problemStart = problems.length;
  const candidates: GitHubRelease[] = [];
  const unconfirmedGaps: UnconfirmedGap[] = [];
  let anchorReached = false;
  let pageFailure = false;
  let pageOneOldestEligibleId: number | null = null;
  let scannedOldestEligibleId: number | null = null;
  let hasMore = false;
  let scannedPages = 0;

  for (
    let pageNumber = 1;
    pageNumber <= input.config.maxBackfillPages;
    pageNumber += 1
  ) {
    let page: GitHubRelease[];
    try {
      page = await fetchReleasePage({
        client,
        repository,
        page: pageNumber,
        perPage: input.config.perPage,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-releases",
          target: client.apiUrl(
            `repos/${repository}/releases?page=${String(pageNumber)}`,
          ),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      pageFailure = true;
      break;
    }
    scannedPages = pageNumber;
    // Only filtered releases may become anchors. Draft and excluded prerelease
    // ids never enter `knownReleases`, so using them here would make the next
    // scan stop at an entry that can never be archived.
    const oldestEligible = selectReleases(page, includePrereleases).at(-1);
    if (oldestEligible !== undefined) {
      if (pageNumber === 1) pageOneOldestEligibleId = oldestEligible.id;
      scannedOldestEligibleId = oldestEligible.id;
    }
    for (const release of page) {
      const known = scopeState.knownReleases[String(release.id)];
      if (release.id === scopeState.anchorReleaseId) {
        anchorReached = true;
        if (
          known !== undefined &&
          known.fingerprint !== releaseFingerprint(release) &&
          !release.draft &&
          (includePrereleases || !release.prerelease)
        ) {
          candidates.push(release);
        }
        break;
      }
      if (known === undefined) {
        if (!release.draft && (includePrereleases || !release.prerelease)) {
          candidates.push(release);
        }
      } else if (known.fingerprint !== releaseFingerprint(release)) {
        if (!release.draft && (includePrereleases || !release.prerelease)) {
          candidates.push(release);
        }
      }
    }
    if (anchorReached) break;
    if (page.length < input.config.perPage) break;
    if (pageNumber === input.config.maxBackfillPages) {
      hasMore = true;
      break;
    }
  }

  if (hasMore) {
    unconfirmedGaps.push({
      scope,
      stage: "releases",
      message: `Release history below page ${String(scannedPages)} was not scanned within maxBackfillPages=${String(input.config.maxBackfillPages)}.`,
    });
  }

  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.published_at ?? left.created_at ?? "");
    const rightTime = Date.parse(right.published_at ?? right.created_at ?? "");
    if (
      Number.isFinite(leftTime) &&
      Number.isFinite(rightTime) &&
      leftTime !== rightTime
    ) {
      return leftTime - rightTime;
    }
    return left.id - right.id;
  });

  let archivedCount = 0;
  let candidateFailures = 0;
  for (const release of candidates) {
    const result = await submitCandidate({
      context,
      config: input.config,
      client,
      state,
      release,
      repository,
      problems,
      scopeState,
    });
    if (result.archived) archivedCount += 1;
    if (!result.completed) candidateFailures += 1;
  }

  if (!pageFailure && candidateFailures === 0) {
    if (pageOneOldestEligibleId !== null) {
      // Page one holds the most recent releases, so anchoring at its oldest
      // eligible entry keeps steady-state syncs on one page while still
      // re-reading every release there for new additions and body revisions.
      // A clean scan has recorded every candidate above the boundary, and the
      // baseline already recorded each eligible page-one entry it saw.
      scopeState.anchorReleaseId = pageOneOldestEligibleId;
    } else if (!anchorReached && scannedOldestEligibleId !== null) {
      // Page one only held draft or filtered prerelease entries. Resume from
      // the oldest eligible release found on later pages instead of leaving an
      // ineligible id or an unchanged boundary in place.
      scopeState.anchorReleaseId = scannedOldestEligibleId;
    }
    await saveGitHubState(context, state);
    if (!hasScopeFailure(problems, problemStart, scope)) {
      input.completedScopes.push(scope);
    }
  } else {
    await saveGitHubState(context, state);
  }

  return { archivedCount, unconfirmedGaps };
}

export async function syncReleases(input: ReleaseCollectionInput): Promise<{
  readonly archivedCount: number;
  readonly unconfirmedGaps: readonly UnconfirmedGap[];
}> {
  let archivedCount = 0;
  const unconfirmedGaps: UnconfirmedGap[] = [];
  for (const target of input.config.releases) {
    if (input.context.signal.aborted) throw input.context.signal.reason;
    const result = await syncRepositoryReleases(
      input,
      target.repository,
      target.includePrereleases,
    );
    archivedCount += result.archivedCount;
    unconfirmedGaps.push(...result.unconfirmedGaps);
  }
  return { archivedCount, unconfirmedGaps };
}

export async function collectReleases(
  input: ReleaseCollectionInput & {
    readonly params: ReleaseCollectParams;
  },
): Promise<{ readonly archivedCount: number }> {
  const { params, context, config, client, state, problems } = input;
  const includeFor = (repository: string): boolean =>
    config.releases.find(
      (target) => target.repository.toLowerCase() === repository.toLowerCase(),
    )?.includePrereleases ?? false;

  const targets = new Map<
    string,
    { readonly repository: string; readonly tags: Set<string>; latest?: number }
  >();
  const addTarget = (repository: string) => {
    const key = repository.toLowerCase();
    let target = targets.get(key);
    if (target === undefined) {
      target = { repository, tags: new Set() };
      targets.set(key, target);
    }
    return target;
  };

  for (const repositoryInput of params.repositories ?? []) {
    try {
      const target = addTarget(parseRepositoryText(repositoryInput));
      target.latest = params.perRepositoryLimit ?? 1;
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "releases",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }
  for (const tagTarget of params.tags ?? []) {
    try {
      addTarget(parseRepositoryText(tagTarget.repository)).tags.add(
        tagTarget.tag,
      );
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "releases",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }
  for (const urlInput of params.urls ?? []) {
    try {
      const parsed = parseGitHubReleaseUrl(urlInput);
      addTarget(parsed.repository).tags.add(parsed.tag);
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "releases",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }

  let archivedCount = 0;
  for (const target of targets.values()) {
    const scope = `releases:${target.repository}`;
    const problemStart = problems.length;
    const includePrereleases = includeFor(target.repository);
    const releases: GitHubRelease[] = [];
    let failed = false;

    if (target.latest !== undefined) {
      const wanted = target.latest;
      const perPage = Math.max(1, Math.min(input.config.perPage, wanted + 1));
      try {
        for (let page = 1; page <= 100; page += 1) {
          const items = await fetchReleasePage({
            client,
            repository: target.repository,
            page,
            perPage,
          });
          for (const release of items) {
            if (release.draft) continue;
            if (!includePrereleases && release.prerelease) continue;
            if (releases.some((existing) => existing.id === release.id)) {
              continue;
            }
            releases.push(release);
            if (releases.length >= wanted) break;
          }
          if (releases.length >= wanted || items.length < perPage) break;
        }
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "reading-releases",
            target: client.apiUrl(`repos/${target.repository}/releases`),
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    for (const tag of target.tags) {
      try {
        const release = await fetchReleaseByTag({
          client,
          repository: target.repository,
          tag,
        });
        if (release === undefined) {
          failed = true;
          problems.push({
            scope,
            stage: "reading-release",
            target: client.apiUrl(
              `repos/${target.repository}/releases/tags/${tag}`,
            ),
            message: `Release tag ${tag} was not found in ${target.repository}.`,
          });
          continue;
        }
        if (release.draft || (release.prerelease && !includePrereleases)) {
          continue;
        }
        releases.push(release);
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "reading-release",
            target: client.apiUrl(
              `repos/${target.repository}/releases/tags/${tag}`,
            ),
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    const seen = new Set<number>();
    for (const release of releases) {
      if (seen.has(release.id)) continue;
      seen.add(release.id);
      const stateKey = target.repository.toLowerCase();
      let scopeState = state.releases[stateKey];
      if (scopeState === undefined) {
        scopeState = {
          initializedAt: context.referenceTime,
          baselineEstablished: false,
          anchorReleaseId: null,
          knownReleases: {},
        };
        state.releases[stateKey] = scopeState;
      }
      const archived = await submitCandidate({
        context,
        config,
        client,
        state,
        release,
        repository: target.repository,
        problems,
        scopeState,
      });
      if (archived.archived) archivedCount += 1;
      if (!archived.completed) failed = true;
    }
    if (!failed && !hasScopeFailure(problems, problemStart, scope)) {
      input.completedScopes.push(scope);
    }
  }

  return { archivedCount };
}
