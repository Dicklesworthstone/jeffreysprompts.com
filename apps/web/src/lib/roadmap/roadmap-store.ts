import { seedFeatures, seedComments } from "./roadmap-seeds";

/**
 * Roadmap & Feature Voting Store
 *
 * In-memory store for feature requests, voting, and roadmap management.
 * Uses globalThis for persistence across HMR in development.
 */

// =============================================================================
// Types
// =============================================================================

export type FeatureStatus =
  | "under_review"
  | "planned"
  | "in_progress"
  | "shipped"
  | "declined";

export interface FeatureRequest {
  id: string;
  title: string;
  description: string;
  useCase?: string;
  status: FeatureStatus;
  statusNote?: string;
  submittedBy?: string;
  submittedByName?: string;
  voteCount: number;
  commentCount: number;
  plannedQuarter?: string;
  shippedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FeatureVote {
  clientFingerprint?: string;
  featureId: string;
  userId: string;
  createdAt: string;
}

export interface FeatureComment {
  id: string;
  featureId: string;
  userId: string;
  userName: string;
  content: string;
  isOfficial: boolean;
  createdAt: string;
}

// Status display configuration
export const STATUS_CONFIG: Record<
  FeatureStatus,
  { label: string; color: string; description: string }
> = {
  under_review: {
    label: "Under Review",
    color: "bg-amber-500/10 text-amber-600 border-amber-500/30",
    description: "New submission being evaluated",
  },
  planned: {
    label: "Planned",
    color: "bg-blue-500/10 text-blue-600 border-blue-500/30",
    description: "Approved and scheduled for development",
  },
  in_progress: {
    label: "In Progress",
    color: "bg-purple-500/10 text-purple-600 border-purple-500/30",
    description: "Currently being developed",
  },
  shipped: {
    label: "Shipped",
    color: "bg-emerald-500/10 text-emerald-600 border-emerald-500/30",
    description: "Live in production",
  },
  declined: {
    label: "Declined",
    color: "bg-muted text-muted-foreground border-muted",
    description: "Won't be implemented",
  },
};

// =============================================================================
// Store Interface
// =============================================================================

interface RoadmapStore {
  features: Map<string, FeatureRequest>;
  votes: Map<string, FeatureVote>;
  clientVoteOwners: Map<string, string>;
  comments: Map<string, FeatureComment>;
}

// =============================================================================
// Global State (survives HMR)
// =============================================================================

declare global {
  interface GlobalThis {
    __jfp_roadmap_store__?: RoadmapStore;
  }
}

const globalStore = globalThis as typeof globalThis & {
  __jfp_roadmap_store__?: RoadmapStore;
};

function getStore(): RoadmapStore {
  if (!globalStore.__jfp_roadmap_store__) {
    globalStore.__jfp_roadmap_store__ = {
      features: new Map(),
      votes: new Map(),
      clientVoteOwners: new Map(),
      comments: new Map(),
    };
    initializeSeedData();
  }
  return globalStore.__jfp_roadmap_store__;
}

// =============================================================================
// Seed Data
// =============================================================================

function initializeSeedData(): void {
  const store = globalStore.__jfp_roadmap_store__!;
  for (const feature of seedFeatures) store.features.set(feature.id, { ...feature });
  for (const comment of seedComments) store.comments.set(comment.id, { ...comment });
}

// =============================================================================
// Read Operations
// =============================================================================

/**
 * Get all feature requests with optional filtering
 */
export function getFeatures(options?: {
  status?: FeatureStatus | FeatureStatus[];
  sortBy?: "votes" | "newest" | "oldest";
  limit?: number;
}, records: Iterable<FeatureRequest> = getStore().features.values()): FeatureRequest[] {
  let features = Array.from(records);

  // Filter by status
  if (options?.status) {
    const statuses = Array.isArray(options.status)
      ? options.status
      : [options.status];
    features = features.filter((f) => statuses.includes(f.status));
  }

  // Sort
  switch (options?.sortBy) {
    case "votes":
      features.sort((a, b) => b.voteCount - a.voteCount);
      break;
    case "newest":
      features.sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      break;
    case "oldest":
      features.sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
      );
      break;
    default:
      // Default: sort by votes
      features.sort((a, b) => b.voteCount - a.voteCount);
  }

  // Limit
  if (options?.limit) {
    features = features.slice(0, options.limit);
  }

  return features;
}

/**
 * Get a single feature by ID
 */
export function getFeature(id: string): FeatureRequest | null {
  const store = getStore();
  return store.features.get(id) ?? null;
}

/**
 * Get features grouped by status for roadmap display
 */
export function getRoadmapByStatus(features = getFeatures()): Record<FeatureStatus, FeatureRequest[]> {

  const grouped: Record<FeatureStatus, FeatureRequest[]> = {
    under_review: [],
    planned: [],
    in_progress: [],
    shipped: [],
    declined: [],
  };

  for (const feature of features) {
    grouped[feature.status].push(feature);
  }

  // Sort each group by votes
  for (const status of Object.keys(grouped) as FeatureStatus[]) {
    grouped[status].sort((a, b) => b.voteCount - a.voteCount);
  }

  return grouped;
}

/**
 * Check if a user has voted for a feature
 */
export function hasUserVoted(featureId: string, userId: string): boolean {
  const store = getStore();
  const voteKey = `${featureId}:${userId}`;
  return store.votes.has(voteKey);
}

/**
 * Get comments for a feature
 */
export function getFeatureComments(featureId: string): FeatureComment[] {
  const store = getStore();
  return Array.from(store.comments.values())
    .filter((c) => c.featureId === featureId)
    .sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
}

// =============================================================================
// Write Operations
// =============================================================================

/**
 * Submit a new feature request
 */
export interface FeatureSubmission {
  title: string;
  description: string;
  useCase?: string;
  submittedBy?: string;
  submittedByName?: string;
  clientFingerprint?: string;
}

export function newFeature(data: FeatureSubmission): FeatureRequest {

  const id = `feat-${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  const feature: FeatureRequest = {
    id,
    title: data.title,
    description: data.description,
    useCase: data.useCase,
    status: "under_review",
    submittedBy: data.submittedBy,
    submittedByName: data.submittedByName,
    voteCount: data.submittedBy ? 1 : 0,
    commentCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  return feature;
}

export function submitFeature(data: FeatureSubmission): FeatureRequest {
  const store = getStore();
  const feature = newFeature(data);
  const { id, createdAt } = feature;
  store.features.set(id, feature);

  // Auto-vote for your own submission
  if (data.submittedBy) {
    const voteKey = `${id}:${data.submittedBy}`;
    store.votes.set(voteKey, {
      featureId: id,
      userId: data.submittedBy,
      createdAt,
      clientFingerprint: data.clientFingerprint,
    });
    if (data.clientFingerprint) store.clientVoteOwners.set(`${id}:${data.clientFingerprint}`, data.submittedBy);
  }

  return feature;
}

/**
 * Vote for a feature
 */
export function voteForFeature(
  featureId: string,
  userId: string,
  options?: { clientFingerprint?: string }
): { success: boolean; error?: string; voteCount?: number } {
  const store = getStore();
  const feature = store.features.get(featureId);

  if (!feature) {
    return { success: false, error: "Feature not found" };
  }

  const voteKey = `${featureId}:${userId}`;
  const clientVoteKey = options?.clientFingerprint
    ? `${featureId}:${options.clientFingerprint}`
    : null;

  if (store.votes.has(voteKey)) {
    return { success: false, error: "Already voted" };
  }

  if (clientVoteKey && store.clientVoteOwners.has(clientVoteKey)) {
    return { success: false, error: "Already voted" };
  }

  store.votes.set(voteKey, {
    featureId,
    userId,
    createdAt: new Date().toISOString(),
    clientFingerprint: options?.clientFingerprint,
  });
  if (clientVoteKey) {
    store.clientVoteOwners.set(clientVoteKey, userId);
  }

  feature.voteCount += 1;
  feature.updatedAt = new Date().toISOString();

  return { success: true, voteCount: feature.voteCount };
}

/**
 * Remove vote from a feature
 */
export function unvoteFeature(
  featureId: string,
  userId: string,
  _options?: { clientFingerprint?: string }
): { success: boolean; voteCount?: number; error?: string } {
  const store = getStore();
  const feature = store.features.get(featureId);

  if (!feature) {
    return { success: false, error: "Feature not found" };
  }

  const voteKey = `${featureId}:${userId}`;

  const vote = store.votes.get(voteKey);
  if (!vote) {
    return { success: false, error: "No vote to remove" };
  }

  store.votes.delete(voteKey);
  if (vote.clientFingerprint) store.clientVoteOwners.delete(`${featureId}:${vote.clientFingerprint}`);
  feature.voteCount = Math.max(0, feature.voteCount - 1);
  feature.updatedAt = new Date().toISOString();

  return { success: true, voteCount: feature.voteCount };
}

/**
 * Add a comment to a feature
 */
export function addComment(data: {
  featureId: string;
  userId: string;
  userName: string;
  content: string;
  isOfficial?: boolean;
}): FeatureComment | null {
  const store = getStore();
  const feature = store.features.get(data.featureId);

  if (!feature) {
    return null;
  }

  const id = `comment-${crypto.randomUUID()}`;

  const comment: FeatureComment = {
    id,
    featureId: data.featureId,
    userId: data.userId,
    userName: data.userName,
    content: data.content,
    isOfficial: data.isOfficial ?? false,
    createdAt: new Date().toISOString(),
  };

  store.comments.set(id, comment);
  feature.commentCount += 1;
  feature.updatedAt = new Date().toISOString();

  return comment;
}

// =============================================================================
// Admin Operations
// =============================================================================

/**
 * Update feature status (admin only)
 */
export function updateFeatureStatus(
  featureId: string,
  status: FeatureStatus,
  options?: {
    statusNote?: string;
    plannedQuarter?: string;
  }
): FeatureRequest | null {
  const store = getStore();
  const feature = store.features.get(featureId);

  if (!feature) {
    return null;
  }

  feature.status = status;
  feature.updatedAt = new Date().toISOString();

  if (options?.statusNote !== undefined) {
    feature.statusNote = options.statusNote;
  }

  if (options?.plannedQuarter !== undefined) {
    feature.plannedQuarter = options.plannedQuarter;
  }

  if (status === "shipped") {
    feature.shippedAt ??= feature.updatedAt;
  } else {
    delete feature.shippedAt;
  }

  return feature;
}

// =============================================================================
// Statistics
// =============================================================================

export interface RoadmapStats {
  totalFeatures: number;
  underReview: number;
  planned: number;
  inProgress: number;
  shipped: number;
  declined: number;
  totalVotes: number;
}

export function getRoadmapStats(features = getFeatures()): RoadmapStats {

  return {
    totalFeatures: features.length,
    underReview: features.filter((f) => f.status === "under_review").length,
    planned: features.filter((f) => f.status === "planned").length,
    inProgress: features.filter((f) => f.status === "in_progress").length,
    shipped: features.filter((f) => f.status === "shipped").length,
    declined: features.filter((f) => f.status === "declined").length,
    totalVotes: features.reduce((sum, f) => sum + f.voteCount, 0),
  };
}
