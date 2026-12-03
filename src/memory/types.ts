export type MemoryKind = "errata" | "fact" | "index";
export type TrustTier = "T1" | "T2" | "T3";
export type MemoryDomain = "product" | "ums" | "ones" | "windows-tools" | "global";
export type EntryStatus = "active" | "archived" | "candidate";

export interface MemoryRef {
  type: "file" | "archive" | "ones";
  path: string;
  anchor?: string;
  docDate?: string;
  sha256?: string;
}

export interface MemoryEntry {
  id: string;
  kind: MemoryKind;
  trust: TrustTier;
  status: EntryStatus;
  domain: MemoryDomain;
  scope: string[];
  text: string;
  asOf: string;
  reviewAfter?: string | null;
  locked?: boolean;
  compiled?: boolean;
  dirtyReason?: string | null;
  refs: MemoryRef[];
  promotedFromIndex?: string | null;
  archivedAt?: string;
  archivedBy?: string;
  archivedReason?: string;
  supersededBy?: string;
  meta: {
    createdAt: string;
    updatedAt: string;
    author: string;
    hits: number;
    lastHitAt?: string | null;
    recentHitDates?: Record<string, number>;
  };
}

export interface MemoryStoreState {
  version: 1;
  revision: string;
  initialOptimizationConfirmed: boolean;
  lastOptimizedAt: string | null;
  legacySourceDigest?: string;
  entries: MemoryEntry[];
}

export interface MemoryPolicyConfig {
  nightlyEnabled: boolean;
  nightlyTime: string;
  timeZone: string;
  promptBudgetBytes: number;
  indexBudgetBytes: number;
  coldIndexDays: number;
  hotIndexPromoteHits: number;
  coldFactDemoteDays: number;
  maxArchiveTotalBytes: number;
  circuitBreakerRatio: number;
  daytimeReconcileEnabled: boolean;
  daytimeIndexEnabled: boolean;
  daytimeArchiveEnabled: boolean;
  dailyArchiveQuota: number;
  wecomWriteMode: "candidate" | "admin_only" | "direct";
  trustedWecomUsers: string[];
  customOptimizerPrompt: string;
}

export const ONE_GIB_BYTES = 1024 * 1024 * 1024;

export const DEFAULT_MEMORY_POLICY: MemoryPolicyConfig = {
  nightlyEnabled: true,
  nightlyTime: "00:00",
  timeZone: "Asia/Shanghai",
  promptBudgetBytes: 32768,
  indexBudgetBytes: 10240,
  coldIndexDays: 30,
  hotIndexPromoteHits: 5,
  coldFactDemoteDays: 45,
  maxArchiveTotalBytes: ONE_GIB_BYTES,
  circuitBreakerRatio: 0.15,
  daytimeReconcileEnabled: true,
  daytimeIndexEnabled: true,
  daytimeArchiveEnabled: true,
  dailyArchiveQuota: 5,
  wecomWriteMode: "candidate",
  trustedWecomUsers: [],
  customOptimizerPrompt: "",
};

export type MutationAction =
  | "import_legacy"
  | "reconcile_fact"
  | "retire_fact"
  | "distill_fact"
  | "upsert_index"
  | "delete_index"
  | "archive_document"
  | "patch_archive"
  | "retire_archive"
  | "remember"
  | "candidate_submit"
  | "candidate_approve"
  | "candidate_reject"
  | "admin_upsert"
  | "admin_archive"
  | "admin_restore"
  | "admin_lock"
  | "nightly_optimize"
  | "bootstrap_optimize"
  | "undo"
  | "rollback";

export interface MutationLedgerEntry {
  id: string;
  timestamp: string;
  action: MutationAction;
  actor: string;
  sessionId?: string;
  summary: string;
  evidence?: string;
  snapshotId?: string;
  undone?: boolean;
  beforeEntries: MemoryEntry[];
  afterEntries: MemoryEntry[];
}

export interface OptimizerClusterChange {
  kind:
    | "delete_generic"
    | "retire_superseded"
    | "merge_compress"
    | "compress_entry"
    | "reconcile_doc"
    | "overflow_archive"
    | "evict_cold_index"
    | "add_trajectory_index"
    | "promote_hot_index"
    | "demote_cold_fact"
    | "repair_ref";
  reason: string;
  beforeIds: string[];
  beforePreview?: string;
  afterEntries: MemoryEntry[];
  archiveSlug?: string;
  archiveTitle?: string;
  archiveMarkdown?: string;
  verifierRejected?: string;
}

export interface OptimizerRunRecord {
  id: string;
  mode: "bootstrap" | "nightly" | "dry_run";
  status: "running" | "ready_to_confirm" | "circuit_breaker_paused" | "committed" | "failed" | "cancelled";
  startedAt: string;
  finishedAt: string | null;
  baseRevision: string;
  resultRevision?: string;
  snapshotId?: string;
  summary: string;
  error?: string;
  circuitBreakerReason?: string;
  metrics: {
    beforeActiveCount: number;
    afterActiveCount: number;
    beforePromptBytes: number;
    afterPromptBytes: number;
    deletedGenericCount: number;
    mergedClusterCount: number;
    reconciledDocCount: number;
    overflowArchivedCount: number;
    addedIndexCount: number;
    evictedIndexCount: number;
    promotedHotCount: number;
    demotedColdCount: number;
    verifierBlockedCount: number;
    modelRequests: number;
    inputTokens: number;
    outputTokens: number;
  };
  changes: OptimizerClusterChange[];
  proposedEntries?: MemoryEntry[];
  proposedArchives?: { slug: string; title: string; markdown: string; scope: string[] }[];
}

export const MEMORY_ARCHIVES_REL_DIR = "urovo-product-expert/_shared/memory-archives";
export const ENTERPRISE_MEMORY_HEADER = "# Enterprise Memory";
