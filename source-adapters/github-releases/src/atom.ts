// Releases Atom feed fetcher and parser built on @rowanmanning/feed-parser.
import {
  fetchSourceResponse,
  readFailureDiagnosticContext,
  SourceRequestError,
  type SourceAccessClient,
} from "@binny/source-adapter-sdk";
import {
  parseGitHubReleaseAtomTarget,
  type GitHubReleaseAtomTarget,
} from "@binny/source-adapter-sdk/github-releases";
import { parseFeed } from "@rowanmanning/feed-parser";

const atomAccept =
  "application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8";
const defaultAtomUserAgent = "Binny-GitHubReleases/1.0";

export interface AtomReleaseEntry {
  readonly target: GitHubReleaseAtomTarget;
  readonly atomEntryId: string | null;
  readonly atomUpdatedAt: string | null;
  readonly title: string | null;
  readonly content: string | null;
}

export interface AtomFeedValidators {
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}

export type FetchAtomFeedResult =
  | {
      readonly status: "not-modified";
      readonly validators: AtomFeedValidators;
    }
  | {
      readonly status: "ok";
      readonly entries: readonly AtomReleaseEntry[];
      readonly unparseableEntries: number;
      readonly validators: AtomFeedValidators;
    };

export class AtomFeedError extends SourceRequestError {
  constructor(
    message: string,
    context: {
      readonly target: string;
      readonly statusCode?: number | undefined;
      readonly abortCause?: ReturnType<
        typeof readFailureDiagnosticContext
      >["abortCause"];
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      stage: "fetching-atom",
      target: context.target,
      ...(context.statusCode === undefined
        ? {}
        : { statusCode: context.statusCode }),
      ...(context.abortCause === undefined
        ? {}
        : { abortCause: context.abortCause }),
      ...(context.cause === undefined ? {} : { cause: context.cause }),
    });
    this.name = "AtomFeedError";
  }
}

export function parseGitHubReleasesAtom(
  xml: string,
  feedUrl: string,
): {
  readonly entries: readonly AtomReleaseEntry[];
  readonly unparseableEntries: number;
} {
  const parsed = parseFeed(xml);
  const entries: AtomReleaseEntry[] = [];
  let unparseableEntries = 0;

  for (const item of parsed.items) {
    const json = item.toJSON();
    // Read raw XML <updated> before feed-parser's Date parsing strips timezone offsets.
    const rawUpdated =
      item.element.findElementWithName("updated")?.textContent.trim() || null;
    const rawId =
      item.element.findElementWithName("id")?.textContent.trim() ||
      json.id ||
      null;
    const target = parseGitHubReleaseAtomTarget({
      entryUrl: json.url,
      entryId: rawId,
      feedUrl,
    });
    if (target === undefined) {
      unparseableEntries += 1;
      continue;
    }
    entries.push({
      target,
      atomEntryId: rawId,
      atomUpdatedAt: rawUpdated,
      title: json.title,
      content: json.content ?? json.description,
    });
  }

  return { entries, unparseableEntries };
}

export async function fetchGitHubReleasesAtom(options: {
  readonly atomUrl: string;
  readonly signal: AbortSignal;
  readonly validators?: AtomFeedValidators | undefined;
  readonly sourceAccess?:
    | {
        readonly client: SourceAccessClient;
        readonly groupId: string;
      }
    | undefined;
}): Promise<FetchAtomFeedResult> {
  const headers: Record<string, string> = {
    accept: atomAccept,
    "user-agent": defaultAtomUserAgent,
    ...(options.validators?.etag === undefined
      ? {}
      : { "if-none-match": options.validators.etag }),
    ...(options.validators?.lastModified === undefined
      ? {}
      : { "if-modified-since": options.validators.lastModified }),
  };

  const runFetch = () =>
    fetchSourceResponse({
      url: options.atomUrl,
      signal: options.signal,
      stage: "fetching-atom",
      headers,
    });

  let response;
  try {
    if (options.sourceAccess !== undefined) {
      const origin = new URL(options.atomUrl).origin;
      response = await options.sourceAccess.client.withAdmission(
        {
          groupId: options.sourceAccess.groupId,
          source: "site",
          origin,
        },
        runFetch,
      );
    } else {
      response = await runFetch();
    }
  } catch (error) {
    if (options.signal.aborted) {
      throw options.signal.reason ?? error;
    }
    const diagnostics = readFailureDiagnosticContext(error);
    throw new AtomFeedError(
      error instanceof Error ? error.message : String(error),
      {
        target: diagnostics.target ?? options.atomUrl,
        abortCause: diagnostics.abortCause,
        cause: error,
      },
    );
  }

  const etag = response.headers.get("etag") ?? undefined;
  const lastModified = response.headers.get("last-modified") ?? undefined;
  const validators: AtomFeedValidators = {
    ...(etag === undefined ? {} : { etag }),
    ...(lastModified === undefined ? {} : { lastModified }),
  };

  if (response.status === 304) {
    await response.cancelBody();
    return { status: "not-modified", validators };
  }

  if (
    options.sourceAccess !== undefined &&
    (response.status === 429 || response.status === 503)
  ) {
    const retryAfter = response.headers.get("retry-after") ?? undefined;
    await options.sourceAccess.client.observeResponse(
      {
        groupId: options.sourceAccess.groupId,
        source: "site",
        origin: new URL(options.atomUrl).origin,
      },
      {
        status: response.status,
        ...(retryAfter === undefined ? {} : { retryAfter }),
      },
    );
  }

  if (!response.ok) {
    await response.cancelBody();
    throw new AtomFeedError(
      `Releases Atom feed returned HTTP ${response.status} for ${options.atomUrl}.`,
      {
        target: options.atomUrl,
        statusCode: response.status,
      },
    );
  }

  const body = await response.text();
  try {
    const parsed = parseGitHubReleasesAtom(body, options.atomUrl);
    return {
      status: "ok",
      entries: parsed.entries,
      unparseableEntries: parsed.unparseableEntries,
      validators,
    };
  } catch (error) {
    throw new AtomFeedError(
      `Failed to parse Releases Atom XML for ${options.atomUrl}: ${error instanceof Error ? error.message : String(error)}`,
      {
        target: options.atomUrl,
        cause: error,
      },
    );
  }
}
