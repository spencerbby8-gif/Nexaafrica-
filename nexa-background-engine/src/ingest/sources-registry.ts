// Source registry for the B1 shadow ingest workflow.
//
// Each entry defines the feed URL(s), feed kind, and adapter-specific
// context (board slug / company name / WWR category) needed to map items.
// Feed URLs are hardcoded here only — the trigger endpoint cannot override
// them. This prevents the internal endpoint from becoming an unrestricted
// URL-fetch mechanism.

import type { ShadowSource } from "../types";

export interface SourceRegistryEntry {
  source: ShadowSource;
  feedUrl: string;
  feedKind: "json" | "rss";
  /** Additional page URLs for multi-page JSON feeds (himalayas: 5 pages × 20). */
  feedUrls?: string[];
  /** Greenhouse board slug (greenhouse sources only). */
  boardSlug?: string;
  /** Greenhouse company name (greenhouse sources only). */
  companyName?: string;
  /** WWR category slug (weworkremotely sources only). */
  wwrCategory?: string;
}

/**
 * The five B1 shadow sources. Ordered smallest → largest so the first manual
 * trigger is fast and the workflow is proven before the multi-MB feeds.
 *
 * Includes the largest WWR feed (sales-and-marketing: 6.1 MB, 608 items) and
 * the largest Greenhouse feed (cloudflare: 9.9 MB, 551 items).
 */
export const SOURCE_REGISTRY: Record<ShadowSource, SourceRegistryEntry> = {
  remotive: {
    source: "remotive",
    feedUrl: "https://remotive.com/api/remote-jobs",
    feedKind: "json",
  },
  remoteok: {
    source: "remoteok",
    feedUrl: "https://remoteok.com/api?limit=100",
    feedKind: "json",
  },
  himalayas: {
    source: "himalayas",
    feedUrl: "https://himalayas.app/jobs/api?limit=20&offset=0",
    feedKind: "json",
    feedUrls: [
      "https://himalayas.app/jobs/api?limit=20&offset=0",
      "https://himalayas.app/jobs/api?limit=20&offset=20",
      "https://himalayas.app/jobs/api?limit=20&offset=40",
      "https://himalayas.app/jobs/api?limit=20&offset=60",
      "https://himalayas.app/jobs/api?limit=20&offset=80",
    ],
  },
  "wwr-sales": {
    source: "wwr-sales",
    feedUrl: "https://weworkremotely.com/categories/remote-sales-and-marketing-jobs.rss",
    feedKind: "rss",
    wwrCategory: "sales-and-marketing",
  },
  "greenhouse-cloudflare": {
    source: "greenhouse-cloudflare",
    feedUrl: "https://boards-api.greenhouse.io/v1/boards/cloudflare/jobs?content=true",
    feedKind: "json",
    boardSlug: "cloudflare",
    companyName: "Cloudflare",
  },
};

export function resolveSourceEntry(
  source: ShadowSource,
  overrides?: { boardSlug?: string; companyName?: string; wwrCategory?: string },
): SourceRegistryEntry {
  const entry = SOURCE_REGISTRY[source];
  if (!entry) throw new Error(`unknown shadow source: ${source}`);
  return {
    ...entry,
    boardSlug: overrides?.boardSlug ?? entry.boardSlug,
    companyName: overrides?.companyName ?? entry.companyName,
    wwrCategory: overrides?.wwrCategory ?? entry.wwrCategory,
  };
}
