import { z } from "zod";
import { createRedisCommand } from "../redis-command";
import * as local from "./referral-store";
import type { Referral, ReferralStats } from "./referral-store";

export class ReferralUnavailableError extends Error {
  constructor() { super("Referrals are temporarily unavailable. Please try again later."); }
}

const referralSchema = z.object({
  id: z.uuid(), referrerId: z.string(), refereeId: z.string(), codeUsed: z.string(),
  status: z.enum(["pending", "converted", "rewarded"]),
  referrerReward: z.string().nullable(), refereeReward: z.string().nullable(),
  convertedAt: z.iso.datetime().nullable(), rewardedAt: z.iso.datetime().nullable(), createdAt: z.iso.datetime(),
});

function decode(raw: unknown): Referral {
  try {
    if (typeof raw !== "string") throw new Error();
    return referralSchema.parse(JSON.parse(raw));
  } catch { throw new ReferralUnavailableError(); }
}

const prefix = "jfp:{referrals:v1}:";
const records = prefix + "records";
const claims = prefix + "claims";
function statusKey(user: string, status: Referral["status"]) {
  return prefix + status + ":" + user;
}

// The read checks all three key types before the first write. Claims are
// unique across referrers, including simultaneous requests on different workers.
const APPLY = `
local claimed = redis.call('HEXISTS', KEYS[2], ARGV[1])
if claimed == 1 then return 0 end
if redis.call('HEXISTS', KEYS[1], ARGV[2]) == 1 or redis.call('ZSCORE', KEYS[3], ARGV[2]) then
  return redis.error_reply('Referral id collision')
end
redis.call('HSET', KEYS[1], ARGV[2], ARGV[3])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('ZADD', KEYS[3], ARGV[4], ARGV[2])
return 1`;

// Only the caller that observed the current row may advance it. Award and
// yearly-cap checks share a transaction with the status-index update.
const ADVANCE = `
if redis.call('HGET', KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
if not redis.call('ZSCORE', KEYS[2], ARGV[1]) or redis.call('ZSCORE', KEYS[3], ARGV[1]) then
  return redis.error_reply('Invalid referral index')
end
if ARGV[5] ~= '' and redis.call('ZCOUNT', KEYS[3], ARGV[5], ARGV[6]) >= tonumber(ARGV[7]) then return -1 end
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('ZADD', KEYS[3], ARGV[4], ARGV[1])
redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
return 1`;

const SUMMARY = `
local counts, rows = {}, {}
for i = 2, 4 do
  table.insert(counts, redis.call('ZCARD', KEYS[i]))
  if ARGV[3] == '1' then
    for _, id in ipairs(redis.call('ZRANGE', KEYS[i], 0, -1)) do
      local raw = redis.call('HGET', KEYS[1], id)
      if not raw then return redis.error_reply('Missing referral record') end
      table.insert(rows, raw)
    end
  end
end
table.insert(counts, redis.call('ZCOUNT', KEYS[4], ARGV[1], ARGV[2]))
return {counts, rows}`;

function yearBounds(now: Date) {
  const year = now.getUTCFullYear();
  return [Date.UTC(year, 0, 1), Date.UTC(year + 1, 0, 1) - 1];
}

interface ReferralRepository {
  hasClaim(refereeId: string): Promise<boolean>;
  apply(input: { code: string; refereeId: string }): Promise<Referral | { error: string }>;
  summary(user: string, includeDetails: boolean): Promise<{ stats: ReferralStats; referrals: Referral[] }>;
  convert(refereeId: string): Promise<Referral | null>;
  reward(id: string): Promise<Referral | { error: string }>;
}

export function createReferralRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): ReferralRepository {
  if (config.url === undefined && config.token === undefined) {
    return {
      hasClaim: async id => local.getReferralByReferee(id) !== null,
      apply: async input => local.applyReferralCode(input),
      summary: async (id, details) => ({
        stats: local.getReferralStats(id), referrals: details ? local.getReferralsByReferrer(id) : [],
      }),
      convert: async id => local.convertReferral(id),
      reward: async id => local.awardReferralReward(id),
    };
  }

  const command = createRedisCommand(config, () => new ReferralUnavailableError());
  const { MAX_REWARD_MONTHS_PER_YEAR, REFERRER_REWARD_MONTHS } = local.REFERRAL_CONSTANTS;
  async function advance(id: string, operation: "convert" | "reward", refereeId?: string) {
    const raw = await command(["HGET", records, id]);
    if (raw === null && operation === "reward") return { error: "Referral not found." };
    if (typeof raw !== "string") throw new ReferralUnavailableError();
    const previous = decode(raw);
    if (previous.id !== id || (refereeId !== undefined && previous.refereeId !== refereeId)) throw new ReferralUnavailableError();
    if (previous.status !== (operation === "convert" ? "pending" : "converted")) return null;

    const now = new Date();
    const row: Referral = operation === "convert"
      ? { ...previous, status: "converted", convertedAt: now.toISOString() }
      : { ...previous, status: "rewarded", rewardedAt: now.toISOString(), referrerReward: REFERRER_REWARD_MONTHS + " month free Premium" };
    const [start, end] = yearBounds(now);
    const result = await command(["EVAL", ADVANCE, 3, records, statusKey(row.referrerId, previous.status),
      statusKey(row.referrerId, row.status), id, raw, JSON.stringify(row), now.valueOf(),
      operation === "reward" ? start : "", end, Math.floor(MAX_REWARD_MONTHS_PER_YEAR / REFERRER_REWARD_MONTHS)]);
    if (result === 0) return null;
    if (result === -1 && operation === "reward") return { error: "Referrer has reached the yearly reward cap." };
    if (result !== 1) throw new ReferralUnavailableError();
    return row;
  }

  return {
    async hasClaim(id) {
      const found = await command(["HEXISTS", claims, id]);
      if (found !== 0 && found !== 1) throw new ReferralUnavailableError();
      return found === 1;
    },
    async apply(input) {
      const row = local.newReferral(input);
      if ("error" in row) return row;
      const result = await command(["EVAL", APPLY, 3, records, claims, statusKey(row.referrerId, "pending"),
        row.refereeId, row.id, JSON.stringify(row), Date.parse(row.createdAt)]);
      if (result === 0) return { error: "You have already used a referral code." };
      if (result !== 1) throw new ReferralUnavailableError();
      return row;
    },
    async convert(refereeId) {
      const id = await command(["HGET", claims, refereeId]);
      if (id === null) return null;
      if (typeof id !== "string") throw new ReferralUnavailableError();
      const row = await advance(id, "convert", refereeId);
      if (row && "error" in row) throw new ReferralUnavailableError();
      return row;
    },
    async reward(id) {
      return await advance(id, "reward") ?? { error: "Referral must be converted before rewarding." };
    },
    async summary(user, details) {
      const raw = await command(["EVAL", SUMMARY, 4, records,
        statusKey(user, "pending"), statusKey(user, "converted"), statusKey(user, "rewarded"),
        ...yearBounds(new Date()), details ? "1" : "0"]);
      if (!Array.isArray(raw) || raw.length !== 2 || !Array.isArray(raw[0]) || !Array.isArray(raw[1]) ||
        raw[0].length !== 4 || !raw[0].every(n => Number.isSafeInteger(n) && n >= 0)) throw new ReferralUnavailableError();
      const [pendingReferrals, convertedReferrals, rewardedReferrals, yearRewards] = raw[0] as number[];
      const totalReferrals = pendingReferrals + convertedReferrals + rewardedReferrals;
      if (yearRewards > rewardedReferrals || raw[1].length !== (details ? totalReferrals : 0)) throw new ReferralUnavailableError();
      const referrals = raw[1].map(decode);
      if (referrals.some(row => row.referrerId !== user)) throw new ReferralUnavailableError();
      referrals.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { referrals, stats: { pendingReferrals, convertedReferrals, rewardedReferrals, totalReferrals,
        totalRewardsEarned: yearRewards * REFERRER_REWARD_MONTHS } };
    },
  };

}

export const referralRepository = createReferralRepository();
