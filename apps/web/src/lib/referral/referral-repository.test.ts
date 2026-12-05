// @vitest-environment node
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReferralRepository, ReferralUnavailableError } from "./referral-repository";
import { getOrCreateReferralCode, REFERRAL_CONSTANTS } from "./referral-store";

const config = { url: "https://referral.example.test", token: "test" };
const redisServer = process.env.JFP_TEST_REDIS_SERVER;
const redisCli = process.env.JFP_TEST_REDIS_CLI;
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("propagates a configured storage failure instead of acknowledging a local claim", async () => {
  const repository = createReferralRepository({ url: config.url });
  const { code } = getOrCreateReferralCode("referrer");
  await expect(repository.apply({ code, refereeId: "reader" })).rejects.toBeInstanceOf(ReferralUnavailableError);
  await expect(repository.summary("referrer", false)).rejects.toBeInstanceOf(ReferralUnavailableError);
  await expect(repository.hasClaim("reader")).rejects.toBeInstanceOf(ReferralUnavailableError);
});

describe.skipIf(!redisServer || !redisCli)("referral lifecycle with real Redis", () => {
  it("serializes claims and rewards across workers and serves matching totals and detail", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jfp-referral-"));
    const socket = join(dir, "redis.sock");
    const server = spawn(redisServer!, ["--port", "0", "--unixsocket", socket, "--dir", dir, "--save", "", "--appendonly", "no"]);
    const run = promisify(execFile);
    async function command(...args: string[]) {
      const { stdout } = await run(redisCli!, ["-s", socket, "-2", "--json", ...args]);
      return JSON.parse(stdout);
    }
    try {
      await vi.waitFor(async () => expect(await command("PING")).toBe("PONG"), { timeout: 5000 });
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
        Response.json({ result: await command(...JSON.parse(String(init.body)).map(String)) }));
      const writer = createReferralRepository(config);
      const reader = createReferralRepository(config);
      const { code } = getOrCreateReferralCode("author");
      const attempts = await Promise.all([writer, reader].map(client => client.apply({ code, refereeId: "first" })));
      expect(attempts.filter(row => "id" in row)).toHaveLength(1);
      expect(await reader.hasClaim("first")).toBe(true);
      const cap = REFERRAL_CONSTANTS.MAX_REWARD_MONTHS_PER_YEAR;
      const rows = [];
      for (let i = 0; i <= cap; i++) {
        const refereeId = "member-" + i;
        await writer.apply({ code, refereeId });
        const converted = await reader.convert(refereeId);
        if (!converted) throw new Error("Expected a converted referral");
        rows.push(converted);
      }
      const repeated = await Promise.all([reader.reward(rows[0].id), writer.reward(rows[0].id)]);
      expect(repeated.filter(row => "id" in row)).toHaveLength(1);
      for (const row of rows.slice(1, -2)) {
        expect(await writer.reward(row.id)).toMatchObject({ status: "rewarded" });
      }
      const awards = await Promise.all(rows.slice(-2).map(row => reader.reward(row.id)));
      expect(awards.filter(row => "error" in row)).toEqual([{ error: "Referrer has reached the yearly reward cap." }]);
      const snapshot = await reader.summary("author", true);
      expect(snapshot.stats).toEqual({ totalReferrals: cap + 2, pendingReferrals: 1, convertedReferrals: 1,
        rewardedReferrals: cap, totalRewardsEarned: cap });
      expect(snapshot.referrals).toHaveLength(snapshot.stats.totalReferrals);
      expect(snapshot.referrals.filter(row => row.status === "rewarded")).toHaveLength(cap);
      expect(await writer.summary("author", false)).toEqual({ stats: snapshot.stats, referrals: [] });
      expect((await reader.summary("other", true)).referrals).toEqual([]);
    } finally {
      if (server.exitCode === null) {
        const done = once(server, "exit");
        server.kill("SIGTERM");
        await done;
      }
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});
