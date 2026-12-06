import * as z from "zod";

import type { GitHubBinContext, GitHubExtensions } from "../bin.ts";
import type { GitHubClient } from "../client.ts";
import type { GitHubBinConfig } from "../config.ts";
import { normalizeDocumentPath, parseRepositoryText } from "../config.ts";
import {
  computeSubstantiveHash,
  prepareGitHubMarkdown,
  uploadGitHubMedia,
} from "../markdown-media.ts";
import type { CollectionProblem } from "../problems.ts";
import { hasScopeFailure, problemFromError } from "../problems.ts";
import {
  encodeRepositoryPath,
  repositoryFromHtmlUrl,
  resolveRepositoryBranch,
  splitRepository,
} from "../repository.ts";
import type { GitHubPersistentState } from "../state.ts";
import { saveGitHubState } from "../state.ts";
import { buildDocumentTitle } from "../titles.ts";

const documentContentSchema = z.object({
  type: z.string().default("file"),
  encoding: z.string().optional(),
  size: z.number().int().nonnegative().default(0),
  content: z.string().optional(),
  path: z.string().min(1),
  sha: z.string().min(1),
  html_url: z.string().optional(),
  download_url: z.string().nullable().optional(),
});

type DocumentSnapshot = {
  readonly markdown: string;
  readonly blobSha: string;
  readonly sizeBytes: number;
  readonly htmlUrl: string;
};

export type DocumentCollectParams = {
  readonly targets?:
    | readonly {
        readonly repository: string;
        readonly path: string;
        readonly branch?: string | undefined;
      }[]
    | undefined;
};

type DocumentCollectionInput = {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly state: GitHubPersistentState;
  readonly problems: CollectionProblem[];
  readonly completedScopes: string[];
  readonly initializedScopes: string[];
};

function documentScope(repository: string, path: string): string {
  return `documents:${repository}:${path}`;
}

function documentStateKey(
  repository: string,
  branch: string | null,
  path: string,
): string {
  return `${repository.toLowerCase()}:${(branch ?? "*").toLowerCase()}:${path.toLowerCase()}`;
}

function webBlobUrl(input: {
  readonly client: GitHubClient;
  readonly owner: string;
  readonly repo: string;
  readonly branch: string;
  readonly path: string;
}): string {
  const encodedBranch = input.branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${input.client.webRepositoryUrl(input.owner, input.repo)}/blob/${encodedBranch}/${encodeRepositoryPath(input.path)}`;
}

async function fetchDocument(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
}): Promise<DocumentSnapshot | undefined> {
  const { owner, repo } = splitRepository(input.repository);
  const response = await input.client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepositoryPath(input.path)}?ref=${encodeURIComponent(input.branch)}`,
    { stage: "reading-document", allowStatuses: [404] },
  );
  if (response.status === 404) return undefined;
  const parsed = documentContentSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected document record.");
  }
  const content = parsed.data;
  if (content.type !== "file") {
    throw new Error(`GitHub path ${input.path} is not a file.`);
  }

  let markdown: string | undefined;
  if (
    content.content !== undefined &&
    content.content.length > 0 &&
    (content.encoding === undefined || content.encoding === "base64")
  ) {
    markdown = Buffer.from(
      content.content.replace(/\s+/gu, ""),
      "base64",
    ).toString("utf8");
  } else if (content.size === 0) {
    markdown = "";
  }
  if (markdown === undefined) {
    // Contents API omits inline content for files over 1 MiB; read the raw
    // branch URL so tracking still sees the real Markdown bytes.
    const raw = await input.client.requestRawText(
      input.client.rawFileUrl(owner, repo, input.branch, input.path),
      { stage: "reading-document", allowStatuses: [404] },
    );
    if (raw.status === 404) return undefined;
    markdown = raw.text;
  }

  return {
    markdown,
    blobSha: content.sha,
    sizeBytes: content.size,
    htmlUrl:
      content.html_url ??
      webBlobUrl({
        client: input.client,
        owner,
        repo,
        branch: input.branch,
        path: input.path,
      }),
  };
}

function prepareDocument(input: {
  readonly config: GitHubBinConfig;
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly markdown: string;
}) {
  const { owner, repo } = splitRepository(input.repository);
  const cleanResult = prepareGitHubMarkdown({
    markdown: input.markdown,
    config: input.config,
    owner,
    repo,
    ref: input.branch,
    path: input.path,
  });
  const substantiveHash = computeSubstantiveHash({
    text: cleanResult.text,
    markdown: cleanResult.markdown,
    mediaUrls: cleanResult.media.map((candidate) => candidate.url),
  });
  return { cleanResult, substantiveHash };
}

function documentExtensions(input: {
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly blobSha: string;
  readonly sizeBytes: number;
  readonly htmlUrl: string;
}): GitHubExtensions {
  const { owner, repo } = splitRepository(input.repository);
  return {
    recordType: "document",
    repository: input.repository,
    owner,
    repo,
    htmlUrl: input.htmlUrl,
    branch: input.branch,
    documentPath: input.path,
    documentMeta: {
      blobSha: input.blobSha,
      sizeBytes: input.sizeBytes,
    },
  };
}

async function submitDocument(input: {
  readonly context: GitHubBinContext;
  readonly client: GitHubClient;
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly snapshot: DocumentSnapshot;
  readonly cleanResult: ReturnType<typeof prepareGitHubMarkdown>;
  readonly problems: CollectionProblem[];
}): Promise<"complete" | "partial"> {
  const { context, client, repository } = input;
  const media = await uploadGitHubMedia(context, client, input.cleanResult);
  const scope = documentScope(repository, input.path);
  for (const problem of media.problems) {
    input.problems.push({
      scope,
      message: client.sanitize(`Document ${input.path}: ${problem.message}`),
      stage: problem.stage,
      ...(problem.target === undefined ? {} : { target: problem.target }),
      path: ["documents", repository, input.path],
    });
  }

  const title = buildDocumentTitle({
    repository,
    path: input.path,
  });
  const rendered = input.cleanResult.renderArchiveBody(media.uploaded).markdown;
  const cleanedText = input.cleanResult.text.trim();
  const searchText = [title, cleanedText]
    .filter((value) => value.length > 0)
    .join("\n");
  const body =
    rendered.length === 0 && cleanedText.length === 0
      ? undefined
      : {
          ...(rendered.length === 0 ? {} : { markdown: rendered }),
          ...(cleanedText.length === 0 ? {} : { text: cleanedText }),
          ...(searchText.length === 0 ? {} : { searchText }),
        };

  const { owner, repo } = splitRepository(repository);
  await context.archive.submit({
    items: [
      {
        sourceKey: {
          namespace: "github:document",
          key: `${owner}/${repo}:${input.branch}:${input.path}`.toLowerCase(),
        },
        sourceRef: input.snapshot.htmlUrl,
        title,
        sourcePublishedAt: null,
        sourceModifiedAt: null,
        extensions: documentExtensions({
          repository,
          path: input.path,
          branch: input.branch,
          blobSha: input.snapshot.blobSha,
          sizeBytes: input.snapshot.sizeBytes,
          htmlUrl: input.snapshot.htmlUrl,
        }),
        ...(body === undefined ? {} : { body }),
        ...(media.resources.length === 0
          ? {}
          : { resources: [...media.resources] }),
        capture: {
          scope: {
            recordType: "document",
            repository,
            branch: input.branch,
            path: input.path,
            blobSha: input.snapshot.blobSha,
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

async function archiveCurrentDocument(input: {
  readonly collection: DocumentCollectionInput;
  readonly repository: string;
  readonly path: string;
  readonly branch: string;
  readonly scope: string;
  readonly stateKey: string;
}): Promise<{ readonly archived: boolean; readonly completed: boolean }> {
  const { collection } = input;
  const { context, client, state, problems } = collection;
  const problemStart = problems.length;
  try {
    const snapshot = await fetchDocument({
      client,
      repository: input.repository,
      path: input.path,
      branch: input.branch,
    });
    if (snapshot === undefined) {
      problems.push({
        scope: input.scope,
        stage: "reading-document",
        target: client.apiUrl(
          `repos/${input.repository}/contents/${encodeRepositoryPath(input.path)}`,
        ),
        message: `Document ${input.path} was not found in ${input.repository} on ${input.branch}.`,
      });
      return { archived: false, completed: false };
    }
    const canonicalRepository = repositoryFromHtmlUrl(
      snapshot.htmlUrl,
      input.repository,
    );
    const prepared = prepareDocument({
      config: collection.config,
      repository: canonicalRepository,
      path: input.path,
      branch: input.branch,
      markdown: snapshot.markdown,
    });
    const completeness = await submitDocument({
      context,
      client,
      repository: canonicalRepository,
      path: input.path,
      branch: input.branch,
      snapshot,
      cleanResult: prepared.cleanResult,
      problems,
    });
    state.documents[input.stateKey] = {
      initializedAt:
        state.documents[input.stateKey]?.initializedAt ?? context.referenceTime,
      resolvedBranch: input.branch,
      blobSha: snapshot.blobSha,
      substantiveHash: prepared.substantiveHash,
      completeness,
    };
    await saveGitHubState(context, state);
    return {
      archived: true,
      completed: !hasScopeFailure(problems, problemStart, input.scope),
    };
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope: input.scope,
        stage: "archiving-document",
        target: client.apiUrl(
          `repos/${input.repository}/contents/${encodeRepositoryPath(input.path)}`,
        ),
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return { archived: false, completed: false };
  }
}

async function syncRepositoryDocument(
  input: DocumentCollectionInput,
  target: GitHubBinConfig["documents"][number],
): Promise<number> {
  const { context, client, state, problems } = input;
  const scope = documentScope(target.repository, target.path);
  const problemStart = problems.length;
  const stateKey = documentStateKey(
    target.repository,
    target.branch,
    target.path,
  );

  let branch: string | undefined;
  try {
    branch = await resolveRepositoryBranch(
      client,
      target.repository,
      target.branch,
    );
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope,
        stage: "reading-repository",
        target: client.apiUrl(`repos/${target.repository}`),
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return 0;
  }
  if (branch === undefined) {
    problems.push({
      scope,
      stage: "reading-repository",
      message: `Repository ${target.repository} has no resolvable branch for document tracking.`,
      target: client.apiUrl(`repos/${target.repository}`),
    });
    return 0;
  }

  const existing = state.documents[stateKey];
  if (existing === undefined || existing.resolvedBranch !== branch) {
    let snapshot: DocumentSnapshot | undefined;
    try {
      snapshot = await fetchDocument({
        client,
        repository: target.repository,
        path: target.path,
        branch,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-document",
          target: client.apiUrl(
            `repos/${target.repository}/contents/${encodeRepositoryPath(target.path)}`,
          ),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      return 0;
    }
    if (snapshot === undefined) {
      problems.push({
        scope,
        stage: "reading-document",
        target: client.apiUrl(
          `repos/${target.repository}/contents/${encodeRepositoryPath(target.path)}`,
        ),
        message: `Document ${target.path} was not found in ${target.repository} on ${branch}.`,
      });
      return 0;
    }
    const canonicalRepository = repositoryFromHtmlUrl(
      snapshot.htmlUrl,
      target.repository,
    );
    const prepared = prepareDocument({
      config: input.config,
      repository: canonicalRepository,
      path: target.path,
      branch,
      markdown: snapshot.markdown,
    });
    state.documents[stateKey] = {
      initializedAt: context.referenceTime,
      resolvedBranch: branch,
      blobSha: snapshot.blobSha,
      substantiveHash: prepared.substantiveHash,
      completeness: "complete",
    };
    await saveGitHubState(context, state);
    input.completedScopes.push(scope);
    input.initializedScopes.push(scope);
    return 0;
  }

  let snapshot: DocumentSnapshot | undefined;
  try {
    snapshot = await fetchDocument({
      client,
      repository: target.repository,
      path: target.path,
      branch,
    });
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope,
        stage: "reading-document",
        target: client.apiUrl(
          `repos/${target.repository}/contents/${encodeRepositoryPath(target.path)}`,
        ),
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return 0;
  }
  if (snapshot === undefined) {
    problems.push({
      scope,
      stage: "reading-document",
      target: client.apiUrl(
        `repos/${target.repository}/contents/${encodeRepositoryPath(target.path)}`,
      ),
      message: `Document ${target.path} was not found in ${target.repository} on ${branch}.`,
    });
    return 0;
  }

  if (snapshot.blobSha === existing.blobSha) {
    // ADR-0013: an unchanged document is not re-fetched even when its previous
    // capture was partial. Explicit collect can fill the missing media.
    input.completedScopes.push(scope);
    return 0;
  }

  const canonicalRepository = repositoryFromHtmlUrl(
    snapshot.htmlUrl,
    target.repository,
  );
  const prepared = prepareDocument({
    config: input.config,
    repository: canonicalRepository,
    path: target.path,
    branch,
    markdown: snapshot.markdown,
  });

  if (
    snapshot.blobSha !== existing.blobSha &&
    prepared.substantiveHash === existing.substantiveHash
  ) {
    // Display-only image parameters or whitespace changed the Git blob but not
    // the archived substance, so no media download or new version is needed.
    // This also covers a previously partial capture that did not change.
    existing.blobSha = snapshot.blobSha;
    await saveGitHubState(context, state);
    input.completedScopes.push(scope);
    return 0;
  }

  try {
    const completeness = await submitDocument({
      context,
      client,
      repository: canonicalRepository,
      path: target.path,
      branch,
      snapshot,
      cleanResult: prepared.cleanResult,
      problems,
    });
    const scopeState = state.documents[stateKey];
    if (scopeState !== undefined) {
      scopeState.blobSha = snapshot.blobSha;
      scopeState.substantiveHash = prepared.substantiveHash;
      scopeState.completeness = completeness;
    }
    await saveGitHubState(context, state);
    if (!hasScopeFailure(problems, problemStart, scope)) {
      input.completedScopes.push(scope);
    }
    return 1;
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope,
        stage: "archiving-document",
        target: snapshot.htmlUrl,
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return 0;
  }
}

export async function syncDocuments(
  input: DocumentCollectionInput,
): Promise<{ readonly archivedCount: number }> {
  let archivedCount = 0;
  for (const target of input.config.documents) {
    if (input.context.signal.aborted) throw input.context.signal.reason;
    archivedCount += await syncRepositoryDocument(input, target);
  }
  return { archivedCount };
}

export async function collectDocuments(
  input: DocumentCollectionInput & {
    readonly params: DocumentCollectParams;
  },
): Promise<{ readonly archivedCount: number }> {
  const { params, context, client, problems } = input;
  let archivedCount = 0;

  for (const target of params.targets ?? []) {
    if (context.signal.aborted) throw context.signal.reason;
    let repository: string;
    let path: string;
    let configuredBranch: string | null;
    try {
      repository = parseRepositoryText(target.repository);
      path = normalizeDocumentPath(target.path);
      configuredBranch = target.branch ?? null;
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "documents",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      continue;
    }
    const scope = documentScope(repository, path);
    let branch: string | undefined;
    try {
      branch = await resolveRepositoryBranch(
        client,
        repository,
        configuredBranch,
      );
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-repository",
          target: client.apiUrl(`repos/${repository}`),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      continue;
    }
    if (branch === undefined) {
      problems.push({
        scope,
        stage: "reading-repository",
        message: `Repository ${repository} has no resolvable branch for document collection.`,
        target: client.apiUrl(`repos/${repository}`),
      });
      continue;
    }
    const stateKey = documentStateKey(repository, configuredBranch, path);
    const archived = await archiveCurrentDocument({
      collection: input,
      repository,
      path,
      branch,
      scope,
      stateKey,
    });
    if (archived.archived) {
      archivedCount += 1;
    }
    if (archived.completed) {
      input.completedScopes.push(scope);
    }
  }

  return { archivedCount };
}
