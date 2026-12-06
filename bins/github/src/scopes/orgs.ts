import { cleanContent } from "@boringparts/binny-sdk";
import * as z from "zod";

import type { GitHubBinContext, GitHubExtensions } from "../bin.ts";
import type { GitHubClient } from "../client.ts";
import type { GitHubBinConfig } from "../config.ts";
import { parseRepositoryText } from "../config.ts";
import { prepareGitHubMarkdown, uploadGitHubMedia } from "../markdown-media.ts";
import type { CollectionProblem } from "../problems.ts";
import { problemFromError } from "../problems.ts";
import type { GitHubPersistentState } from "../state.ts";
import { saveGitHubState } from "../state.ts";
import { instantSourceTime } from "../time.ts";
import { buildRepoTitle } from "../titles.ts";

const repoSchema = z.object({
  id: z.number().int().optional(),
  name: z.string().min(1),
  full_name: z.string().min(1),
  owner: z
    .object({
      login: z.string().min(1),
    })
    .optional(),
  description: z.string().nullable().optional(),
  fork: z.boolean().default(false),
  archived: z.boolean().default(false),
  disabled: z.boolean().default(false),
  size: z.number().int().nonnegative().default(0),
  stargazers_count: z.number().int().nonnegative().default(0),
  forks_count: z.number().int().nonnegative().default(0),
  open_issues_count: z.number().int().nonnegative().default(0),
  language: z.string().nullable().optional(),
  topics: z.array(z.string()).default([]),
  license: z
    .object({
      spdx_id: z.string().nullable(),
    })
    .nullable()
    .optional(),
  homepage: z.string().nullable().optional(),
  default_branch: z.string().nullable().optional(),
  created_at: z.string().optional(),
  pushed_at: z.string().nullable().optional(),
  updated_at: z.string().optional(),
  html_url: z.string().min(1),
});

const readmeSchema = z.object({
  path: z.string().optional(),
  content: z.string().optional(),
  encoding: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  html_url: z.string().optional(),
  download_url: z.string().nullable().optional(),
});

type GitHubRepo = z.output<typeof repoSchema>;
type GitHubReadme = z.output<typeof readmeSchema>;

export type OrgCollectParams = {
  readonly repositories?: readonly string[] | undefined;
  readonly organizations?: readonly string[] | undefined;
};

type OrgCollectionInput = {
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

function repositoryKey(repository: string): string {
  return repository.toLowerCase();
}

function repositoryOrg(repository: string): string {
  return splitRepository(repository).owner;
}

function createdTime(repo: GitHubRepo): number {
  const parsed = Date.parse(repo.created_at ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function matchesExcludePattern(
  pattern: string | null,
  repo: GitHubRepo,
): boolean {
  if (pattern === null) return false;
  const expression = new RegExp(pattern, "iu");
  return expression.test(repo.name) || expression.test(repo.full_name);
}

function shouldSkipRepo(repo: GitHubRepo, pattern: string | null): boolean {
  return (
    repo.fork ||
    repo.archived ||
    repo.disabled ||
    matchesExcludePattern(pattern, repo)
  );
}

async function fetchOrgReposPage(input: {
  readonly client: GitHubClient;
  readonly org: string;
  readonly page: number;
  readonly perPage: number;
  readonly endpoint: "orgs" | "users";
}): Promise<GitHubRepo[]> {
  const query =
    input.endpoint === "orgs"
      ? "type=public&sort=created&direction=desc"
      : "type=owner&sort=created&direction=desc";
  const response = await input.client.requestJson(
    `${input.endpoint}/${encodeURIComponent(input.org)}/repos?${query}&per_page=${String(input.perPage)}&page=${String(input.page)}`,
    { stage: "listing-organization-repositories" },
  );
  const parsed = z.array(repoSchema).safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected repository list.");
  }
  return parsed.data;
}

async function fetchRepoDetails(
  client: GitHubClient,
  repository: string,
): Promise<GitHubRepo | undefined> {
  const { owner, repo } = splitRepository(repository);
  const response = await client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { stage: "reading-repository", allowStatuses: [404] },
  );
  if (response.status === 404) return undefined;
  const parsed = repoSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected repository record.");
  }
  return parsed.data;
}

async function fetchReadme(
  client: GitHubClient,
  repository: string,
): Promise<{ readonly path: string; readonly markdown: string } | undefined> {
  const { owner, repo } = splitRepository(repository);
  const response = await client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
    { stage: "reading-repository-readme", allowStatuses: [404] },
  );
  if (response.status === 404) return undefined;
  const parsed = readmeSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected README record.");
  }
  return decodeReadme(client, parsed.data);
}

async function decodeReadme(
  client: GitHubClient,
  readme: GitHubReadme,
): Promise<{ readonly path: string; readonly markdown: string } | undefined> {
  const path = readme.path ?? "README.md";
  if (readme.content !== undefined) {
    const encoded = readme.content.replace(/\s+/gu, "");
    if (readme.encoding === undefined || readme.encoding === "base64") {
      try {
        return {
          path,
          markdown: Buffer.from(encoded, "base64").toString("utf8"),
        };
      } catch {
        // Fall through to a raw download when inline content is unusable.
      }
    }
  }
  if (readme.download_url !== null && readme.download_url !== undefined) {
    const response = await client.requestRawText(readme.download_url, {
      stage: "reading-repository-readme",
      allowStatuses: [404],
    });
    if (response.status === 404) return undefined;
    return { path, markdown: response.text };
  }
  return undefined;
}

type RepoDecision =
  | {
      readonly kind: "archive";
      readonly readme:
        | { readonly path: string; readonly markdown: string }
        | undefined;
    }
  | { readonly kind: "pending" };

async function decideRepo(
  client: GitHubClient,
  repo: GitHubRepo,
  repository: string,
): Promise<RepoDecision> {
  const readme = await fetchReadme(client, repository);
  if (readme !== undefined) return { kind: "archive", readme };
  if (
    repo.size === 0 ||
    repo.default_branch === null ||
    repo.default_branch === undefined ||
    repo.default_branch.length === 0 ||
    repo.pushed_at === null ||
    repo.pushed_at === undefined
  ) {
    return { kind: "pending" };
  }
  return { kind: "archive", readme: undefined };
}

function tableRow(label: string, value: string | number | null): string {
  const rendered =
    value === null || String(value).trim().length === 0
      ? "-"
      : String(value).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
  return `| ${label} | ${rendered} |`;
}

function repoMetadataTable(repo: GitHubRepo): string {
  return [
    "| Field | Value |",
    "| --- | --- |",
    tableRow("Repository", repo.full_name),
    tableRow("Description", repo.description ?? null),
    tableRow("Language", repo.language ?? null),
    tableRow("Stars", repo.stargazers_count),
    tableRow("Forks", repo.forks_count),
    tableRow("Open issues", repo.open_issues_count),
    tableRow("License", repo.license?.spdx_id ?? null),
    tableRow("Default branch", repo.default_branch ?? null),
    tableRow("Created", repo.created_at ?? null),
    tableRow("Last push", repo.pushed_at ?? repo.updated_at ?? null),
    tableRow("Homepage", repo.homepage ?? null),
  ].join("\n");
}

function repoExtensions(repo: GitHubRepo): GitHubExtensions {
  const [owner, name] = repo.full_name.split("/");
  return {
    recordType: "repo",
    repository: repo.full_name,
    owner: owner!,
    repo: name!,
    htmlUrl: repo.html_url,
    ...(repo.default_branch === null ||
    repo.default_branch === undefined ||
    repo.default_branch.length === 0
      ? {}
      : { branch: repo.default_branch }),
    ...(repo.language === null || repo.language === undefined
      ? {}
      : { language: repo.language }),
    ...(repo.topics.length === 0 ? {} : { topics: [...repo.topics] }),
    repoMeta: {
      description: repo.description ?? null,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      openIssues: repo.open_issues_count,
      licenseSpdxId: repo.license?.spdx_id ?? null,
      homepage: repo.homepage ?? null,
      defaultBranch: repo.default_branch ?? null,
      createdAt: repo.created_at ?? null,
      pushedAt: repo.pushed_at ?? repo.updated_at ?? null,
    },
  };
}

async function submitRepo(input: {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly repo: GitHubRepo;
  readonly readme:
    | { readonly path: string; readonly markdown: string }
    | undefined;
  readonly problems: CollectionProblem[];
  readonly scope: string;
}): Promise<"complete" | "partial"> {
  const { context, client, repo, readme } = input;
  const [owner, name] = repo.full_name.split("/");
  const branch = repo.default_branch ?? "HEAD";
  const cleanResult =
    readme === undefined
      ? cleanContent("", { format: "markdown" })
      : prepareGitHubMarkdown({
          markdown: readme.markdown,
          config: input.config,
          owner: owner!,
          repo: name!,
          ref: branch,
          path: readme.path,
        });
  const media = await uploadGitHubMedia(context, client, cleanResult);
  for (const problem of media.problems) {
    input.problems.push({
      scope: input.scope,
      message: client.sanitize(`${repo.full_name}: ${problem.message}`),
      stage: problem.stage,
      ...(problem.target === undefined ? {} : { target: problem.target }),
      path: ["orgs", repo.full_name],
    });
  }

  const title = buildRepoTitle({
    repository: repo.full_name,
    repo: repo.name,
    description: repo.description ?? null,
  });
  const renderedReadme = cleanResult.renderArchiveBody(media.uploaded).markdown;
  const bodyMarkdown = [repoMetadataTable(repo), renderedReadme]
    .filter((part) => part.trim().length > 0)
    .join("\n\n");
  const cleanedText = cleanResult.text.trim();
  const searchText = [title, repo.description ?? "", cleanedText]
    .filter((value) => value.trim().length > 0)
    .join("\n");

  await context.archive.submit({
    items: [
      {
        sourceKey: {
          namespace: "github:repo",
          key: repositoryKey(repo.full_name),
        },
        sourceRef: repo.html_url,
        title,
        sourcePublishedAt: instantSourceTime(repo.created_at),
        sourceModifiedAt: instantSourceTime(repo.pushed_at ?? repo.updated_at),
        extensions: repoExtensions(repo),
        body: {
          markdown: bodyMarkdown,
          ...(cleanedText.length === 0 ? {} : { text: cleanedText }),
          searchText,
        },
        ...(media.resources.length === 0
          ? {}
          : { resources: [...media.resources] }),
        capture: {
          scope: {
            recordType: "repo",
            repository: repo.full_name,
            defaultBranch: repo.default_branch ?? null,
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

async function archiveRepo(input: {
  readonly collection: OrgCollectionInput;
  readonly scopeState: GitHubPersistentState["orgs"][string];
  readonly repo: GitHubRepo;
  readonly readme:
    | { readonly path: string; readonly markdown: string }
    | undefined;
  readonly scope: string;
}): Promise<boolean> {
  const { collection, scopeState, repo } = input;
  try {
    const completeness = await submitRepo({
      context: collection.context,
      config: collection.config,
      client: collection.client,
      repo,
      readme: input.readme,
      problems: collection.problems,
      scope: input.scope,
    });
    const key = repositoryKey(repo.full_name);
    scopeState.archivedRepos[key] = {
      archivedAt: collection.context.referenceTime,
      completeness,
    };
    delete scopeState.pendingEmptyRepos[key];
    await saveGitHubState(collection.context, collection.state);
    return true;
  } catch (error) {
    if (collection.context.signal.aborted) {
      throw collection.context.signal.reason ?? error;
    }
    collection.problems.push(
      problemFromError({
        scope: input.scope,
        stage: "archiving-repository",
        target: repo.html_url,
        error,
        sanitize: (message) => collection.client.sanitize(message),
      }),
    );
    return false;
  }
}

async function recordPendingRepo(input: {
  readonly collection: OrgCollectionInput;
  readonly scopeState: GitHubPersistentState["orgs"][string];
  readonly repository: string;
}): Promise<void> {
  const key = repositoryKey(input.repository);
  const existing = input.scopeState.pendingEmptyRepos[key];
  input.scopeState.pendingEmptyRepos[key] = {
    firstSeenAt:
      existing?.firstSeenAt ?? input.collection.context.referenceTime,
    lastCheckedAt: input.collection.context.referenceTime,
  };
  await saveGitHubState(input.collection.context, input.collection.state);
}

async function recheckPendingRepos(input: {
  readonly collection: OrgCollectionInput;
  readonly scopeState: GitHubPersistentState["orgs"][string];
  readonly scope: string;
}): Promise<{
  readonly indexFailure: boolean;
  readonly archivedCount: number;
}> {
  let indexFailure = false;
  let archivedCount = 0;
  for (const repository of Object.keys(input.scopeState.pendingEmptyRepos)) {
    if (input.collection.context.signal.aborted) {
      throw input.collection.context.signal.reason;
    }
    try {
      const repo = await fetchRepoDetails(input.collection.client, repository);
      if (repo === undefined) {
        delete input.scopeState.pendingEmptyRepos[repository];
        await saveGitHubState(input.collection.context, input.collection.state);
        continue;
      }
      const decision = await decideRepo(
        input.collection.client,
        repo,
        repo.full_name,
      );
      if (decision.kind === "pending") {
        const record = input.scopeState.pendingEmptyRepos[repository]!;
        input.scopeState.pendingEmptyRepos[repository] = {
          firstSeenAt: record.firstSeenAt,
          lastCheckedAt: input.collection.context.referenceTime,
        };
        await saveGitHubState(input.collection.context, input.collection.state);
        continue;
      }
      const archived = await archiveRepo({
        collection: input.collection,
        scopeState: input.scopeState,
        repo,
        readme: decision.readme,
        scope: input.scope,
      });
      if (archived) archivedCount += 1;
      else indexFailure = true;
    } catch (error) {
      if (input.collection.context.signal.aborted) {
        throw input.collection.context.signal.reason ?? error;
      }
      indexFailure = true;
      input.collection.problems.push(
        problemFromError({
          scope: input.scope,
          stage: "rechecking-empty-repository",
          target: repository,
          error,
          sanitize: (message) => input.collection.client.sanitize(message),
        }),
      );
    }
  }
  return { indexFailure, archivedCount };
}

async function syncOrg(
  input: OrgCollectionInput,
  org: string,
  excludeRepoPattern: string | null,
): Promise<number> {
  const { context, config, client, state, problems } = input;
  const stateKey = org.toLowerCase();
  const scope = `orgs:${org}`;
  let scopeState = state.orgs[stateKey];
  if (scopeState === undefined) {
    scopeState = {
      initializedAt: context.referenceTime,
      baselineEstablished: false,
      newestCreatedAt: null,
      archivedRepos: {},
      pendingEmptyRepos: {},
    };
    state.orgs[stateKey] = scopeState;
  }
  const baseline = !scopeState.baselineEstablished;

  const pending = await recheckPendingRepos({
    collection: input,
    scopeState,
    scope,
  });
  let archivedCount = pending.archivedCount;
  let endpoint: "orgs" | "users" | undefined;
  let listingFailure = false;
  let indexFailure = pending.indexFailure;
  let maxCreatedAt: string | null = scopeState.newestCreatedAt;
  let stop = false;
  const boundary =
    scopeState.newestCreatedAt === null
      ? undefined
      : Date.parse(scopeState.newestCreatedAt);

  for (let page = 1; !stop; page += 1) {
    let repos: GitHubRepo[];
    try {
      if (endpoint === undefined) {
        const orgResponse = await client.requestJson(
          `orgs/${encodeURIComponent(org)}/repos?type=public&sort=created&direction=desc&per_page=${String(config.perPage)}&page=${String(page)}`,
          {
            stage: "listing-organization-repositories",
            allowStatuses: [404],
          },
        );
        if (orgResponse.status === 404) {
          endpoint = "users";
          repos = await fetchOrgReposPage({
            client,
            org,
            page,
            perPage: config.perPage,
            endpoint,
          });
        } else {
          endpoint = "orgs";
          const parsed = z.array(repoSchema).safeParse(orgResponse.data);
          if (!parsed.success) {
            throw new Error("GitHub returned an unexpected repository list.");
          }
          repos = parsed.data;
        }
      } else {
        repos = await fetchOrgReposPage({
          client,
          org,
          page,
          perPage: config.perPage,
          endpoint,
        });
      }
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      listingFailure = true;
      problems.push(
        problemFromError({
          scope,
          stage: "listing-organization-repositories",
          target: client.apiUrl(
            `${endpoint ?? "orgs"}/${org}/repos?page=${String(page)}`,
          ),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      break;
    }

    for (const repo of repos) {
      const created = createdTime(repo);
      if (
        !baseline &&
        boundary !== undefined &&
        Number.isFinite(boundary) &&
        created <= boundary
      ) {
        stop = true;
        break;
      }
      if (maxCreatedAt === null || created > (Date.parse(maxCreatedAt) || 0)) {
        maxCreatedAt = repo.created_at ?? maxCreatedAt;
      }
      const key = repositoryKey(repo.full_name);
      if (scopeState.archivedRepos[key] !== undefined) continue;
      if (scopeState.pendingEmptyRepos[key] !== undefined) continue;
      if (shouldSkipRepo(repo, excludeRepoPattern)) continue;

      try {
        const decision = await decideRepo(client, repo, repo.full_name);
        if (decision.kind === "pending") {
          await recordPendingRepo({
            collection: input,
            scopeState,
            repository: repo.full_name,
          });
          continue;
        }
        const archived = await archiveRepo({
          collection: input,
          scopeState,
          repo,
          readme: decision.readme,
          scope,
        });
        if (archived) archivedCount += 1;
        else indexFailure = true;
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        indexFailure = true;
        problems.push(
          problemFromError({
            scope,
            stage: "reading-repository",
            target: repo.html_url,
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    if (!stop && repos.length < config.perPage) stop = true;
    if (page >= 100) {
      problems.push({
        scope,
        stage: "listing-organization-repositories",
        message: `Repository listing for ${org} stopped at ${String(page)} pages.`,
      });
      listingFailure = true;
      stop = true;
    }
  }

  if (!listingFailure && !indexFailure) {
    scopeState.baselineEstablished = true;
    if (maxCreatedAt !== null) scopeState.newestCreatedAt = maxCreatedAt;
  }
  await saveGitHubState(context, state);
  if (!listingFailure) input.completedScopes.push(scope);
  if (baseline && !listingFailure && !indexFailure) {
    input.initializedScopes.push(scope);
  }
  return archivedCount;
}

async function fetchFirstOrgRepoPage(input: {
  readonly client: GitHubClient;
  readonly org: string;
  readonly page: number;
  readonly perPage: number;
}): Promise<GitHubRepo[]> {
  const orgResponse = await input.client.requestJson(
    `orgs/${encodeURIComponent(input.org)}/repos?type=public&sort=created&direction=desc&per_page=${String(input.perPage)}&page=${String(input.page)}`,
    {
      stage: "listing-organization-repositories",
      allowStatuses: [404],
    },
  );
  if (orgResponse.status === 404) {
    return await fetchOrgReposPage({
      client: input.client,
      org: input.org,
      page: input.page,
      perPage: input.perPage,
      endpoint: "users",
    });
  }
  const parsed = z.array(repoSchema).safeParse(orgResponse.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected repository list.");
  }
  return parsed.data;
}

/**
 * Explicitly archives the newest non-empty public repository for an
 * organization, which is the representative item used by empty `collect`
 * parameters.
 */
async function collectLatestOrgRepository(
  input: OrgCollectionInput,
  org: string,
): Promise<{ readonly completed: boolean; readonly archived: boolean }> {
  const { context, client, state, problems } = input;
  const scope = `orgs:${org}`;
  const stateKey = org.toLowerCase();
  let scopeState = state.orgs[stateKey];
  if (scopeState === undefined) {
    scopeState = {
      initializedAt: context.referenceTime,
      baselineEstablished: false,
      newestCreatedAt: null,
      archivedRepos: {},
      pendingEmptyRepos: {},
    };
    state.orgs[stateKey] = scopeState;
  }
  const excludePattern =
    input.config.orgs.find(
      (target) => target.org.toLowerCase() === org.toLowerCase(),
    )?.excludeRepoPattern ?? null;

  try {
    for (let page = 1; page <= 100; page += 1) {
      const repos = await fetchFirstOrgRepoPage({
        client,
        org,
        page,
        perPage: input.config.perPage,
      });
      for (const repo of repos) {
        if (shouldSkipRepo(repo, excludePattern)) continue;
        const decision = await decideRepo(client, repo, repo.full_name);
        if (decision.kind === "pending") continue;
        const archived = await archiveRepo({
          collection: input,
          scopeState,
          repo,
          readme: decision.readme,
          scope,
        });
        return { completed: archived, archived };
      }
      if (repos.length < input.config.perPage) break;
    }
    return { completed: true, archived: false };
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope,
        stage: "reading-repository",
        target: client.apiUrl(`orgs/${org}/repos`),
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return { completed: false, archived: false };
  }
}

export async function syncOrgs(
  input: OrgCollectionInput,
): Promise<{ readonly archivedCount: number }> {
  let archivedCount = 0;
  for (const target of input.config.orgs) {
    if (input.context.signal.aborted) throw input.context.signal.reason;
    archivedCount += await syncOrg(
      input,
      target.org,
      target.excludeRepoPattern,
    );
  }
  return { archivedCount };
}

export async function collectOrgs(
  input: OrgCollectionInput & { readonly params: OrgCollectParams },
): Promise<{ readonly archivedCount: number }> {
  const { context, client, state, problems } = input;
  const repositories: string[] = [];
  for (const repositoryInput of input.params.repositories ?? []) {
    try {
      repositories.push(parseRepositoryText(repositoryInput));
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "orgs",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }

  let archivedCount = 0;
  for (const repository of repositories) {
    const org = repositoryOrg(repository);
    const scope = `orgs:${org}`;
    const stateKey = org.toLowerCase();
    let scopeState = state.orgs[stateKey];
    if (scopeState === undefined) {
      scopeState = {
        initializedAt: context.referenceTime,
        baselineEstablished: false,
        newestCreatedAt: null,
        archivedRepos: {},
        pendingEmptyRepos: {},
      };
      state.orgs[stateKey] = scopeState;
    }
    let failed = false;
    try {
      const repo = await fetchRepoDetails(client, repository);
      if (repo === undefined) {
        failed = true;
        problems.push({
          scope,
          stage: "reading-repository",
          target: client.apiUrl(`repos/${repository}`),
          message: `Repository ${repository} was not found.`,
        });
        continue;
      }
      const decision = await decideRepo(client, repo, repo.full_name);
      if (decision.kind === "pending") {
        await recordPendingRepo({
          collection: input,
          scopeState,
          repository: repo.full_name,
        });
        continue;
      }
      const archived = await archiveRepo({
        collection: input,
        scopeState,
        repo,
        readme: decision.readme,
        scope,
      });
      if (archived) archivedCount += 1;
      else failed = true;
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      failed = true;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-repository",
          target: client.apiUrl(`repos/${repository}`),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
    if (!failed) input.completedScopes.push(scope);
  }

  const organizations = [
    ...new Set(
      (input.params.organizations ?? []).map((organization) =>
        organization.trim().toLowerCase(),
      ),
    ),
  ];
  for (const organizationKey of organizations) {
    if (context.signal.aborted) throw context.signal.reason;
    const configured = input.config.orgs.find(
      (target) => target.org.toLowerCase() === organizationKey,
    );
    const organization = configured?.org ?? organizationKey;
    const result = await collectLatestOrgRepository(input, organization);
    if (result.archived) archivedCount += 1;
    if (result.completed) {
      input.completedScopes.push(`orgs:${organization}`);
    }
  }

  return { archivedCount };
}
