// Helpers to convert GitHub Releases into Binny archive items and fingerprints.
import { createHash } from "node:crypto";

import {
  sourceTimeFrom,
  type ArchiveItemSubmissionInput,
} from "@binny/source-adapter-sdk";
import type { GitHubReleaseRecord } from "@binny/source-adapter-sdk/github-releases";

import type { AtomReleaseEntry } from "./atom.ts";

export type DiscoverySource = "atom" | "api-pagination" | "explicit-collect";

export interface GitHubReleaseArchiveExtensions {
  readonly repository: string;
  readonly owner: string;
  readonly repo: string;
  readonly releaseId: number;
  readonly tagName: string;
  readonly releaseName: string | null;
  readonly prerelease: boolean;
  readonly draft: boolean;
  readonly atomUpdatedAt: string | null;
  readonly atomEntryId: string | null;
  readonly htmlUrl: string;
  readonly assetCount: number;
  readonly assetNames: string[];
  readonly assets: {
    readonly id: number;
    readonly name: string;
    readonly label: string | null;
    readonly contentType: string;
    readonly size: number;
    readonly state: string | null;
    readonly downloadCount: number | null;
    readonly browserDownloadUrl: string;
  }[];
  readonly discoverySource: DiscoverySource;
}

function sanitizePostgresText(value: string): string {
  // Strip NUL bytes and unpaired surrogates so PostgreSQL UTF-8 storage never rejects raw notes.
  return value.replaceAll("\u0000", "");
}

export function atomEntryFingerprint(entry: AtomReleaseEntry): string {
  const snapshot = JSON.stringify({
    tagName: entry.target.tagName,
    atomEntryId: entry.atomEntryId,
    atomUpdatedAt: entry.atomUpdatedAt,
    title: entry.title,
    content: entry.content,
  });
  return createHash("sha256").update(snapshot).digest("hex");
}

export function releaseRecordFingerprint(
  release: GitHubReleaseRecord,
  atomUpdatedAt: string | null,
): string {
  const snapshot = JSON.stringify({
    releaseId: release.releaseId,
    tagName: release.tagName,
    name: release.name,
    body: release.body,
    prerelease: release.prerelease,
    draft: release.draft,
    publishedAtRaw: release.publishedAtRaw,
    atomUpdatedAt,
    assets: release.assets,
  });
  return createHash("sha256").update(snapshot).digest("hex");
}

export function buildReleaseArchiveItem(input: {
  readonly repository: string;
  readonly owner: string;
  readonly repo: string;
  readonly release: GitHubReleaseRecord;
  readonly atomUpdatedAt: string | null;
  readonly atomEntryId: string | null;
  readonly discoverySource: DiscoverySource;
}): ArchiveItemSubmissionInput<GitHubReleaseArchiveExtensions> & {
  readonly sourceKey: { readonly namespace: string; readonly key: string };
} {
  const { release } = input;
  const rawBody = sanitizePostgresText(release.body);
  const trimmedBody = rawBody.trim();
  const sourceModifiedAt =
    input.atomUpdatedAt === null ? null : sourceTimeFrom(input.atomUpdatedAt);

  return {
    sourceKey: {
      namespace: "github-releases",
      key: `${input.repository}#${release.releaseId}`,
    },
    sourceRef: release.htmlUrl,
    title: release.title,
    sourcePublishedAt: release.sourcePublishedAt,
    sourceModifiedAt,
    extensions: {
      repository: input.repository,
      owner: input.owner,
      repo: input.repo,
      releaseId: release.releaseId,
      tagName: release.tagName,
      releaseName: release.name,
      prerelease: release.prerelease,
      draft: release.draft,
      atomUpdatedAt: input.atomUpdatedAt,
      atomEntryId: input.atomEntryId,
      htmlUrl: release.htmlUrl,
      assetCount: release.assets.length,
      assetNames: release.assets.map((asset) => asset.name),
      assets: release.assets.map((asset) => ({
        id: asset.id,
        name: asset.name,
        label: asset.label,
        contentType: asset.contentType,
        size: asset.size,
        state: asset.state,
        downloadCount: asset.downloadCount,
        browserDownloadUrl: asset.browserDownloadUrl,
      })),
      discoverySource: input.discoverySource,
    },
    body: {
      markdown: rawBody,
      text: rawBody,
      ...(trimmedBody.length === 0
        ? {}
        : { searchText: `${release.title}\n${trimmedBody}` }),
    },
    capture: {
      scope: {
        repository: input.repository,
        releaseId: release.releaseId,
        tagName: release.tagName,
        discoverySource: input.discoverySource,
      },
      completeness: "complete",
      missing: [],
    },
  };
}
