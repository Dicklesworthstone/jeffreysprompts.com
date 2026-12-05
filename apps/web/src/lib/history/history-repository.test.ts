// @vitest-environment node
import { execFile, spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryRepository, HistoryUnavailableError } from "./history-repository";

const config = { url: "https://history.test", token: "test" };
const search = { userId: "reader", resourceType: "search" as const, resourceId: null, searchQuery: "Écrire", source: null };
const query = { userId: search.userId, resourceType: null, limit: 20 };
afterEach(() => { vi.unstubAllGlobals(); });

it("reports an unavailable configured store for reads, writes, and clears", async () => {
  const remote = createHistoryRepository({ url: config.url });
  await expect(remote.recordView(search)).rejects.toThrow(HistoryUnavailableError);
  await expect(remote.listHistory(query)).rejects.toThrow(HistoryUnavailableError);
  await expect(remote.clearHistory(query.userId)).rejects.toThrow(HistoryUnavailableError);
});

const serverPath = process.env.JFP_TEST_REDIS_SERVER;
const cliPath = process.env.JFP_TEST_REDIS_CLI;
describe.skipIf(!serverPath || !cliPath)("history with real Redis", () => {
  it("merges concurrent views, filters and orders across buckets, and clears only one owner", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jfp-history-"));
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => resolve());
    });
    const address = probe.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const port = String(address.port);
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const server = spawn(serverPath!, ["--bind", "127.0.0.1", "--port", port, "--dir", dir, "--save", "", "--appendonly", "no"]);
    const command = async (...args: string[]) => {
      const { stdout } = await promisify(execFile)(cliPath!, ["-h", "127.0.0.1", "-p", port, "--json", ...args]);
      return JSON.parse(stdout);
    };
    try {
      await vi.waitFor(async () => expect(await command("PING")).toBe("PONG"));
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
        Response.json({ result: await command(...JSON.parse(String(init.body)).map(String)) }));
      const first = createHistoryRepository(config);
      const second = createHistoryRepository(config);
      const [a, b] = await Promise.all([
        first.recordView(search), second.recordView({ ...search, searchQuery: "éCRIRE" }),
      ]);
      expect(a.id).toBe(b.id);
      const prompt = await second.recordView({ ...search, resourceType: "prompt", resourceId: "plan", searchQuery: null });
      await first.recordView({ ...search, userId: "another-reader" });
      expect((await first.listHistory(query)).map(item => item.id)).toEqual([prompt.id, a.id]);
      expect((await second.listHistory({ ...query, resourceType: "search" })).map(item => item.id)).toEqual([a.id]);
      expect(await second.listHistory({ ...query, limit: 1 })).toEqual([prompt]);
      await second.clearHistory(search.userId);
      expect(await first.listHistory(query)).toEqual([]);
      expect(await second.listHistory({ ...query, userId: "another-reader" })).toHaveLength(1);
    } finally {
      server.kill("SIGTERM");
    }
  });
});
