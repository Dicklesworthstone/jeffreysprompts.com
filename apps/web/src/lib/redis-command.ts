/**
 * False on a production site that was built without the Redis settings (next.config.ts).
 * Pages then leave out what cannot work: votes, reviews, tickets and stored share links.
 */
export function siteHasStorage(): boolean {
  return process.env.JFP_NO_STORAGE !== "1";
}

/** Execute one Upstash REST command, including a deadline for reading its body. */
export function createRedisCommand(
  config: { url?: string; token?: string },
  unavailable: () => Error,
) {
  return async function command(args: Array<string | number>): Promise<unknown> {
    let url: URL;
    try {
      if (!config.url || !config.token) throw new Error("Missing Redis configuration");
      url = new URL(config.url);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Unsafe Redis URL");
    } catch {
      throw unavailable();
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, 2000);
      });
      return await Promise.race([deadline, (async () => {
        const response = await fetch(url.href.replace(/\/$/, ""), {
          method: "POST", headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
          body: JSON.stringify(args), cache: "no-store", redirect: "error", signal: controller.signal,
        });
        if (!response.ok) throw unavailable();
        const text = await response.text();
        if (text.length > 8 * 1024 * 1024) throw unavailable();
        const result: unknown = JSON.parse(text);
        if (!result || typeof result !== "object" || !("result" in result) || "error" in result) throw unavailable();
        return result.result;
      })()]);
    } catch {
      throw unavailable();
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}
