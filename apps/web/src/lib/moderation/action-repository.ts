import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as memory from "./action-store";
import { enforcementForStatus, type EnforcementResult } from "./enforcement";
import type { CreateModerationActionInput, ModerationAction, UserStatus } from "./action-store";

export class ModerationStoreUnavailableError extends Error {
  constructor() {
    super("Moderation is temporarily unavailable. Please try again later.");
    this.name = "ModerationStoreUnavailableError";
  }
}

export class ModerationInputError extends Error {
  constructor(message: string) { super(message); this.name = "ModerationInputError"; }
}

export class ModerationConflictError extends Error {
  constructor() {
    super("Moderation changed while saving. Refresh and try again.");
    this.name = "ModerationConflictError";
  }
}

export class ModerationCapacityError extends Error {
  constructor() {
    super("This visitor's moderation history has reached its storage limit.");
    this.name = "ModerationCapacityError";
  }
}

// These are anonymous identifiers issued in signed cookies, not Pro account IDs.
// Preserve their exact spelling; trimming could target a different identity.
const MAX_MODERATION_USER_ID_LENGTH = 200;
const MAX_REVERSAL_REASON_LENGTH = 4000;
export const moderationUserIdSchema = z.string().min(1).max(MAX_MODERATION_USER_ID_LENGTH)
  .refine(value => value === value.trim(), "Visitor ID must not have surrounding whitespace");
const actionTypeSchema = z.enum(["warning", "suspension", "indefinite_suspension", "ban"]);
const reasonSchema = z.enum([
  "spam", "harassment", "hate_speech", "copyright", "impersonation",
  "inappropriate", "terms_violation", "repeated_violations", "other",
]);
const text = (limit: number) => z.string().max(limit).nullable().optional();
const actionFields = {
  actionType: actionTypeSchema,
  reason: reasonSchema,
  details: text(4000),
  internalNotes: text(4000),
  contentId: text(200),
  contentType: text(80),
  durationDays: z.number().int().min(1).max(3650).nullable().optional(),
};
function validDuration(input: { actionType: memory.ActionType; durationDays?: number | null }): boolean {
  return input.actionType === "suspension" ? input.durationDays != null : input.durationDays == null;
}
const durationMessage = "Temporary suspensions require a duration of 1–3650 days; other actions must omit durationDays.";
const createSchema = z.object({
  ...actionFields, userId: moderationUserIdSchema, performedBy: moderationUserIdSchema,
}).strict().refine(validDuration, durationMessage);
export const moderationCommandSchema = z.union([
  z.object(actionFields).strict().refine(validDuration, durationMessage),
  z.object({ action: z.literal("reverse"), actionId: z.uuid(), reason: text(MAX_REVERSAL_REASON_LENGTH) }).strict(),
]);
const reverseSchema = z.object({
  actionId: z.uuid(), userId: moderationUserIdSchema.optional(),
  reversedBy: moderationUserIdSchema, reason: text(MAX_REVERSAL_REASON_LENGTH),
}).strict();
type ReverseInput = z.infer<typeof reverseSchema>;

const timestamp = z.iso.datetime().refine(value => new Date(value).toISOString() === value);
const recordSchema = z.object({
  id: z.uuid(), userId: moderationUserIdSchema, actionType: actionTypeSchema,
  reason: reasonSchema, severity: z.number().int().min(1).max(4),
  details: text(4000), internalNotes: text(4000), contentId: text(200), contentType: text(80),
  startsAt: timestamp, createdAt: timestamp, performedBy: moderationUserIdSchema,
  endsAt: timestamp.nullable(), reversedAt: timestamp.nullable(),
  reversedBy: moderationUserIdSchema.nullable(), reversalReason: text(MAX_REVERSAL_REASON_LENGTH),
}).strict().refine(action =>
  action.severity === memory.getActionSeverity(action.actionType) &&
  action.startsAt === action.createdAt &&
  (action.actionType === "suspension"
    ? action.endsAt !== null && Date.parse(action.endsAt) > Date.parse(action.startsAt)
    : action.endsAt === null) &&
  (action.reversedAt === null
    ? action.reversedBy === null && action.reversalReason == null
    : action.reversedBy !== null && Date.parse(action.reversedAt) >= Date.parse(action.createdAt))
);

export const MAX_MODERATION_ACTIONS_PER_USER = 1000;
// Keep the escaped UTF-8 REST response within the transport's byte budget.
const MAX_HISTORY_RESPONSE_BYTES = 6 * 1024 * 1024;
function historyResponseBytes(raw: string): number {
  return Buffer.byteLength(JSON.stringify({ result: raw }), "utf8");
}
// Reserve room to reverse every admitted action, including the largest valid
// actor and reason. Control characters expand once in the stored JSON and again
// in the REST response. Subtract only an empty object so optional metadata keys
// are covered too; the longest ISO timestamp also covers extended Date years.
const MAX_REVERSAL_RESPONSE_GROWTH = historyResponseBytes(JSON.stringify({
  reversedAt: new Date(8640000000000000).toISOString(),
  reversedBy: "\u0000".repeat(MAX_MODERATION_USER_ID_LENGTH),
  reversalReason: "\u0000".repeat(MAX_REVERSAL_REASON_LENGTH),
})) - historyResponseBytes(JSON.stringify({}));
const snapshotSchema = z.object({
  version: z.literal(1), userId: moderationUserIdSchema,
  actions: z.array(recordSchema).max(MAX_MODERATION_ACTIONS_PER_USER),
}).strict();

export interface UserModerationState {
  userId: string;
  status: UserStatus;
  actions: ModerationAction[];
}

export interface ModerationRepository {
  state(userId: string): Promise<UserModerationState>;
  get(actionId: string): Promise<ModerationAction | null>;
  create(input: CreateModerationActionInput): Promise<ModerationAction>;
  reverse(input: ReverseInput): Promise<ModerationAction | null>;
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ModerationInputError(parsed.error.issues[0]?.message ?? "Invalid moderation request.");
  return parsed.data;
}

const KEY = "jfp:{moderation:v1}:records";
function field(kind: "user" | "action", id: string): string {
  return kind + ":" + createHash("sha256").update(id).digest("hex");
}

function encodeHistory(userId: string, actions: ModerationAction[], reserveReversals = false): string {
  if (actions.length > MAX_MODERATION_ACTIONS_PER_USER) throw new ModerationCapacityError();
  const raw = JSON.stringify(snapshotSchema.parse({ version: 1, userId, actions }));
  const reversalReserve = reserveReversals
    ? actions.filter(action => !action.reversedAt).length * MAX_REVERSAL_RESPONSE_GROWTH
    : 0;
  if (historyResponseBytes(raw) + reversalReserve > MAX_HISTORY_RESPONSE_BYTES) {
    throw new ModerationCapacityError();
  }
  return raw;
}

function decodeHistory(raw: unknown, userId: string): ModerationAction[] {
  if (raw === null) return [];
  try {
    if (typeof raw !== "string" || historyResponseBytes(raw) > MAX_HISTORY_RESPONSE_BYTES) {
      throw new Error("Invalid moderation history");
    }
    const snapshot = snapshotSchema.parse(JSON.parse(raw));
    if (snapshot.userId !== userId || snapshot.actions.some(action => action.userId !== userId) ||
        new Set(snapshot.actions.map(action => action.id)).size !== snapshot.actions.length) {
      throw new Error("Moderation identity mismatch");
    }
    return snapshot.actions;
  } catch {
    throw new ModerationStoreUnavailableError();
  }
}

// Read only the target visitor's history. Its lease prevents lost bans and
// reversals across workers without contending on unrelated visitors' leases.
// One HSET writes history plus its immutable action -> visitor pointer, so no
// second write can fail after the restriction has already been stored.
// Compare a fingerprint and byte length instead of resending the old history:
// a write stays within the provider's request limit even near storage capacity.
// Older full-string CAS workers still operate on the same stored JSON bytes.
const WRITE = `
local kind = redis.call('TYPE', KEYS[1]).ok
if kind ~= 'none' and kind ~= 'hash' then return redis.error_reply('Invalid moderation storage type') end
local previous = redis.call('HGET', KEYS[1], ARGV[1])
if previous then
  if #previous ~= tonumber(ARGV[7]) or redis.sha1hex(previous) ~= ARGV[2] then return 0 end
elseif ARGV[2] ~= '' or tonumber(ARGV[7]) ~= 0 then
  return 0
end
local owner = redis.call('HGET', KEYS[1], ARGV[4])
if ARGV[6] == 'create' then
  if owner then return redis.error_reply('Moderation action already indexed') end
elseif ARGV[6] == 'reverse' then
  if owner ~= ARGV[5] then return redis.error_reply('Moderation action index mismatch') end
else
  return redis.error_reply('Invalid moderation operation')
end
if ARGV[6] == 'create' then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3], ARGV[4], ARGV[5])
else
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
end
return 1
`;

export function createModerationRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): ModerationRepository {
  const useMemory = config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production";
  const command = createRedisCommand(config, () => new ModerationStoreUnavailableError());
  const memoryActions = (userId: string) => structuredClone(memory.listModerationActions({
    userId, includeExpired: true, includeReversed: true, limit: Number.MAX_SAFE_INTEGER,
  }));
  async function read(userId: string) {
    const raw = await command(["HGET", KEY, field("user", userId)]);
    return { raw: raw as string | null, actions: decodeHistory(raw, userId) };
  }
  async function owner(actionId: string): Promise<string | null> {
    const value = await command(["HGET", KEY, field("action", actionId)]);
    if (value === null) return null;
    const parsed = moderationUserIdSchema.safeParse(value);
    if (!parsed.success) throw new ModerationStoreUnavailableError();
    return parsed.data;
  }
  async function mutate(
    userId: string, actionId: string, operation: "create" | "reverse",
    apply: (actions: ModerationAction[]) => ModerationAction | null,
  ): Promise<ModerationAction | null> {
    for (let attempt = 0; attempt < 12; attempt++) {
      const snapshot = await read(userId);
      const previous = JSON.stringify(snapshot.actions);
      const action = apply(snapshot.actions);
      if (JSON.stringify(snapshot.actions) === previous) return action;
      const next = encodeHistory(userId, snapshot.actions, operation === "create");
      const fingerprint = snapshot.raw === null ? "" : createHash("sha1").update(snapshot.raw, "utf8").digest("hex");
      const previousBytes = snapshot.raw === null ? 0 : Buffer.byteLength(snapshot.raw, "utf8");
      const saved = await command(["EVAL", WRITE, 1, KEY, field("user", userId),
        fingerprint, next, field("action", actionId), userId, operation, previousBytes]);
      if (saved === 1) return action;
      // A lost acknowledgment might follow a successful write; retry only an
      // explicit failed lease, never timeouts or malformed transport responses.
      if (saved !== 0) throw new ModerationStoreUnavailableError();
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 5 + Math.floor(Math.random() * 20)));
    }
    throw new ModerationConflictError();
  }

  return {
    async state(rawUserId) {
      const userId = parseInput(moderationUserIdSchema, rawUserId);
      const actions = useMemory ? memoryActions(userId) : (await read(userId)).actions;
      return { userId, status: memory.moderationStatusForActions(actions), actions };
    },
    async get(rawActionId) {
      const actionId = parseInput(z.uuid(), rawActionId);
      if (useMemory) return structuredClone(memory.getModerationAction(actionId));
      const userId = await owner(actionId);
      if (userId === null) return null;
      const action = (await read(userId)).actions.find(item => item.id === actionId);
      if (!action) throw new ModerationStoreUnavailableError();
      return action;
    },
    async create(rawInput) {
      const input = parseInput(createSchema, rawInput);
      const action = memory.buildModerationAction(input);
      if (useMemory) {
        // Check capacity before touching the shared development store.
        encodeHistory(input.userId, [action, ...memoryActions(input.userId)], true);
        return structuredClone(memory.createModerationAction(input));
      }
      const result = await mutate(input.userId, action.id, "create", actions => {
        actions.unshift(action);
        return action;
      });
      if (!result) throw new ModerationStoreUnavailableError();
      return result;
    },
    async reverse(rawInput) {
      const input = parseInput(reverseSchema, rawInput);
      const userId = useMemory ? memory.getModerationAction(input.actionId)?.userId ?? null : await owner(input.actionId);
      if (userId === null || (input.userId !== undefined && input.userId !== userId)) return null;
      const apply = (actions: ModerationAction[]): ModerationAction | null => {
        const action = actions.find(item => item.id === input.actionId);
        if (!action) throw new ModerationStoreUnavailableError();
        if (action.reversedAt) return action;
        action.reversedAt = new Date(Math.max(Date.now(), Date.parse(action.createdAt))).toISOString();
        action.reversedBy = input.reversedBy;
        action.reversalReason = input.reason ?? null;
        return action;
      };
      if (useMemory) {
        const actions = memoryActions(userId);
        apply(actions);
        encodeHistory(userId, actions);
        return structuredClone(memory.reverseModerationAction(input));
      }
      return mutate(userId, input.actionId, "reverse", apply);
    },
  };
}

export const getUserModerationState = (userId: string) => createModerationRepository().state(userId);
export const getModerationAction = (actionId: string) => createModerationRepository().get(actionId);
export const createModerationAction = (input: CreateModerationActionInput) => createModerationRepository().create(input);
export const reverseModerationAction = (input: ReverseInput) => createModerationRepository().reverse(input);
export const checkUserStatus = async (userId: string): Promise<UserStatus> => (await getUserModerationState(userId)).status;
export const enforceUserAccess = async (userId: string): Promise<EnforcementResult> => enforcementForStatus(await checkUserStatus(userId));
