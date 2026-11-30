import chalk from "chalk";
import { version } from "../../package.json";
import { chmodSync, constants, copyFileSync, createWriteStream, existsSync, linkSync, renameSync, unlinkSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createHash, randomBytes } from "crypto";
import { spawn } from "child_process";
import { loadConfig, saveConfig } from "../lib/config";
import { shouldOutputJson } from "../lib/utils";
import { compareVersions } from "../lib/version";

// Add imports for hidden command
// These are used for the hidden `update-check-internal` command
export async function internalUpdateCheckCommand() {
  const config = loadConfig();
  
  try {
    const release = await fetchLatestRelease();
    const latestVersion = release.tag_name.replace(/^v/, "");
    recordUpdateCheck(config.updates, latestVersion);
    // Silent success - state is saved in config
  } catch {
    // Silent failure
  }
}

const GITHUB_OWNER = "Dicklesworthstone";
const GITHUB_REPO = "jeffreysprompts.com";
const RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const NETWORK_TIMEOUT_MS = 30_000;

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = NETWORK_TIMEOUT_MS): Promise<Response> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  // The response body shares the deadline, including reads after headers arrive.
  return fetch(url, { ...options, signal });
}

interface UpdateCliOptions {
  check?: boolean;
  force?: boolean;
  json?: boolean;
}

interface GithubRelease {
  tag_name: string;
  name: string;
  published_at: string;
  html_url: string;
  assets: Array<{
    name: string;
    browser_download_url: string;
    size: number;
  }>;
}

interface UpdateResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  message: string;
  error?: string;
  downloadUrl?: string;
  assetName?: string;
}

function getBinaryName(): string {
  const platform = process.platform;
  const arch = process.arch;

  if ((platform === "darwin" || platform === "linux") && (arch === "arm64" || arch === "x64")) {
    return `jfp-${platform}-${arch}`;
  }
  if (platform === "win32" && arch === "x64") return "jfp-windows-x64.exe";

  throw new Error(`Unsupported platform: ${platform}-${arch}`);
}

async function fetchLatestRelease(): Promise<GithubRelease> {
  const response = await fetchWithTimeout(RELEASE_API, {
    headers: {
      Accept: "application/vnd.github.v3+json",
      "User-Agent": `jfp-cli/${version}`,
    },
  });

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("No releases found for this repository");
    }
    if (response.status === 403) {
      throw new Error("GitHub API rate limit exceeded. Try again later.");
    }
    throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
  }

  return (await response.json()) as GithubRelease;
}

async function downloadFile(url: string, destPath: string, expectedSize: number, jsonOutput: boolean): Promise<string> {
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) {
    throw new Error("The release has no valid binary size.");
  }
  const response = await fetchWithTimeout(url, {
    headers: { "User-Agent": `jfp-cli/${version}` },
  }, 10 * 60_000);
  if (!response.ok || !response.body) {
    throw new Error(`Download failed: ${response.status} ${response.statusText}`);
  }

  const hash = createHash("sha256");
  const showProgress = !jsonOutput && process.stderr.isTTY;
  let downloaded = 0;
  let lastUpdate = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloaded += chunk.length;
      if (downloaded > expectedSize) {
        callback(new Error("Downloaded binary exceeds the published size."));
        return;
      }
      hash.update(chunk);
      if (showProgress && Date.now() - lastUpdate > 150) {
        process.stderr.write(`\rDownloading: ${Math.floor(100 * downloaded / expectedSize)}%`);
        lastUpdate = Date.now();
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.from(response.body),
      meter,
      createWriteStream(destPath, { flags: "wx", mode: 0o700 }),
    );
  } finally {
    if (showProgress) process.stderr.write("\n");
  }
  if (downloaded !== expectedSize) throw new Error("Downloaded binary is incomplete.");
  return hash.digest("hex");
}

async function fetchChecksumForAsset(
  release: GithubRelease,
  assetName: string
): Promise<string | null> {
  const sumsAsset = release.assets.find((asset) => asset.name === "SHA256SUMS.txt");
  if (sumsAsset) {
    const response = await fetchWithTimeout(sumsAsset.browser_download_url, {
      headers: { "User-Agent": `jfp-cli/${version}` },
    });
    if (response.ok) {
      const text = await response.text();
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const [hash, file] = trimmed.split(/\s+/, 2);
        if (!hash || !file) continue;
        const normalized = file.replace(/^\*?/, "");
        if (normalized === assetName) {
          return hash.toLowerCase();
        }
      }
    }
  }

  const directAsset = release.assets.find((asset) => asset.name === `${assetName}.sha256`);
  if (directAsset) {
    const response = await fetchWithTimeout(directAsset.browser_download_url, {
      headers: { "User-Agent": `jfp-cli/${version}` },
    });
    if (response.ok) {
      const text = await response.text();
      const [hash] = text.trim().split(/\s+/, 1);
      return hash ? hash.toLowerCase() : null;
    }
  }

  return null;
}

function recordUpdateCheck(
  configUpdates: { autoCheck: boolean; autoUpdate: boolean; channel: "stable" | "beta"; lastCheck: string | null; latestKnownVersion?: string | null },
  latestVersion?: string
) {
  const next = {
    ...configUpdates,
    lastCheck: new Date().toISOString(),
    latestKnownVersion: latestVersion ?? configUpdates.latestKnownVersion,
  };
  saveConfig({ updates: next });
}

function getCurrentBinaryPath(): string {
  const execPath = process.execPath;
  const basename = execPath.split(/[/\\]/).pop() || "";

  // Check if running via bun or node runtime (not compiled)
  if (/^(bun|node)(\.\w+)?$/i.test(basename)) {
    throw new Error(
      "Self-update is only available for compiled binaries.\n" +
        "When running via bun/node, update by pulling the latest code and rebuilding."
    );
  }

  return execPath;
}

async function verifyBinary(path: string, expectedVersion: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(path, ["--version"], {
      stdio: ["ignore", "pipe", "ignore"],
    });

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 5000);

    let output = "";
    child.stdout?.on("data", (data) => {
      if (output.length < 1024) output += data.toString().slice(0, 1024 - output.length);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      const versionField = output.trim().split(/\s+/)[0];
      resolve(!timedOut && code === 0 &&
        (versionField === expectedVersion || versionField === `jfp/${expectedVersion}`));
    });

    child.on("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });
  });
}

function replaceBinary(currentPath: string, newPath: string): void {
  const backupPath = `${currentPath}.bak`;
  // Windows requires moving the running image before replacing it.
  if (process.platform === "win32") {
    if (existsSync(backupPath)) renameSync(backupPath, `${backupPath}.prev-${Date.now()}`);
    renameSync(currentPath, backupPath);
    try {
      renameSync(newPath, currentPath);
    } catch (error) {
      renameSync(backupPath, currentPath);
      throw error;
    }
    return;
  }

  // Keep the live path executable until the verified replacement is ready.
  const stagedBackup = `${newPath}.bak`;
  try {
    try {
      linkSync(currentPath, stagedBackup);
    } catch {
      copyFileSync(currentPath, stagedBackup, constants.COPYFILE_EXCL);
    }
    if (existsSync(backupPath)) {
      renameSync(backupPath, `${backupPath}.prev-${Date.now()}`);
    }
    renameSync(stagedBackup, backupPath);
    renameSync(newPath, currentPath);
  } finally {
    if (existsSync(stagedBackup)) unlinkSync(stagedBackup);
  }
}

export async function updateCliCommand(options: UpdateCliOptions = {}) {
  const jsonOutput = shouldOutputJson(options);
  const config = loadConfig();
  let tempPath: string | null = null;
  const result: UpdateResult = {
    currentVersion: version,
    latestVersion: "",
    hasUpdate: false,
    message: "",
  };

  try {
    if (!jsonOutput) {
      console.log(chalk.dim("Checking for updates..."));
    }

    const release = await fetchLatestRelease();
    recordUpdateCheck(config.updates, release.tag_name.replace(/^v/, ""));

    result.latestVersion = release.tag_name.replace(/^v/, "");
    const comparison = compareVersions(version, result.latestVersion);
    result.hasUpdate = comparison < 0;

    if (comparison === 0 && !options.force) {
      result.message = `You are running the latest version (${version})`;
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(chalk.green("✓ " + result.message));
      }
      return;
    }

    if (comparison > 0) {
      result.message = `You are running a newer version (${version}) than the latest release (${result.latestVersion})`;
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(chalk.yellow("! " + result.message));
      }
      return;
    }

    result.message = comparison === 0
      ? `Reinstalling current version (${version})`
      : `Update available: ${version} -> ${result.latestVersion}`;

    const binaryName = getBinaryName();
    const asset = release.assets.find((a) => a.name === binaryName);

    if (!asset) throw new Error(`No binary found for ${process.platform}-${process.arch}`);

    result.downloadUrl = asset.browser_download_url;
    result.assetName = asset.name;

    if (options.check) {
      if (jsonOutput) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(chalk.yellow("! " + result.message));
        console.log(chalk.dim("Run 'jfp update-cli' to update"));
      }
      return;
    }

    if (!jsonOutput) {
      console.log(chalk.yellow("! " + result.message));
      if (!config.updates.autoUpdate) {
        console.log(chalk.dim("Auto-update is disabled in config; running manual update."));
      }
    }

    const currentPath = getCurrentBinaryPath();

    // Use random suffix to prevent predictable temp file attacks (TOCTOU mitigation)
    const randomSuffix = randomBytes(8).toString("hex");
    tempPath = `${currentPath}.update-${randomSuffix}${process.platform === "win32" ? ".exe" : ""}`;
    if (!jsonOutput) {
      console.log(chalk.dim("Downloading " + asset.name + "..."));
    }

    const expectedHash = await fetchChecksumForAsset(release, asset.name);
    if (!expectedHash || !/^[0-9a-f]{64}$/.test(expectedHash)) {
      throw new Error("Missing or invalid release checksum. Refusing to update without verification.");
    }
    const actualHash = await downloadFile(asset.browser_download_url, tempPath, asset.size, jsonOutput);
    if (actualHash !== expectedHash) throw new Error("Checksum verification failed.");

    if (process.platform !== "win32") chmodSync(tempPath, 0o755);
    if (!(await verifyBinary(tempPath, result.latestVersion))) {
      throw new Error(`New binary failed to report the expected version ${result.latestVersion}.`);
    }
    replaceBinary(currentPath, tempPath);
    tempPath = null;

    result.message = `Successfully updated to ${result.latestVersion}`;
    if (jsonOutput) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(chalk.green("✓ " + result.message));
      console.log(chalk.dim("Restart jfp to use the new version"));
    }
  } catch (err) {
    if (tempPath && existsSync(tempPath)) {
      try {
        unlinkSync(tempPath);
      } catch {
        // best effort cleanup
      }
    }
    result.error = err instanceof Error ? err.message : String(err);
    if (jsonOutput) {
      console.log(JSON.stringify({ ...result, error: result.error }, null, 2));
    } else {
      console.log(chalk.red("x Update check failed: " + result.error));
    }
    process.exit(1);
  }
}
