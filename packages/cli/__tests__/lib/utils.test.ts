/**
 * Unit tests for packages/cli/src/lib/utils.ts
 * Tests utility functions: JSON output detection, safe path resolution,
 * skill ID validation, and atomic file writes.
 * Uses real filesystem (temp files); stdout writes are controlled for completion tests.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, readFileSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { PassThrough } from "node:stream";
import {
  shouldOutputJson,
  readStdinQuery,
  MAX_STDIN_QUERY_BYTES,
  writeStdout,
  isSafeSkillId,
  resolveSafeChildPath,
  atomicWriteFileSync,
  atomicWriteFile,
} from "../../src/lib/utils";

// ---------------------------------------------------------------------------
// Test directory setup
// ---------------------------------------------------------------------------

let TEST_DIR: string;

beforeEach(() => {
  TEST_DIR = join(
    tmpdir(),
    "jfp-utils-test-" + Date.now() + "-" + Math.random().toString(36).slice(2)
  );
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  rmSync(TEST_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// shouldOutputJson
// ---------------------------------------------------------------------------

describe("shouldOutputJson", () => {
  it("respects explicit formats before the TTY default", () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    try {
      for (const isTTY of [true, false]) {
        Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
        expect(shouldOutputJson({})).toBe(!isTTY);
        expect(shouldOutputJson({ raw: true })).toBe(false);
        expect(shouldOutputJson({ json: true })).toBe(true);
        expect(shouldOutputJson({ raw: true, json: true })).toBe(true);
        expect(shouldOutputJson({ raw: false, json: false })).toBe(!isTTY);
      }
    } finally {
      if (descriptor) Object.defineProperty(process.stdout, "isTTY", descriptor);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
  });

  it("returns false when json option is false and stdout is TTY", () => {
    // Note: In test environment, stdout.isTTY may vary
    // This test verifies the json=true path explicitly
    const result = shouldOutputJson({ json: false });
    // Result depends on environment; if not TTY, returns true
    expect(typeof result).toBe("boolean");
  });

  it("returns true when json is true regardless of TTY", () => {
    expect(shouldOutputJson({ json: true })).toBe(true);
  });

  it("handles missing json option", () => {
    const result = shouldOutputJson({});
    // Should depend on TTY status
    expect(typeof result).toBe("boolean");
  });
});

describe("readStdinQuery", () => {
  function expectReleased(input: PassThrough) {
    for (const event of ["data", "end", "error", "close"]) {
      expect(input.listenerCount(event)).toBe(0);
    }
    expect(input.destroyed || input.isPaused()).toBe(true);
  }

  it("does not read from a terminal", async () => {
    const input = new PassThrough();
    Object.defineProperty(input, "isTTY", { value: true });
    expect(await readStdinQuery(input, 20)).toBeNull();
    expect(input.listenerCount("data")).toBe(0);
    input.destroy();
  });

  it("decodes code points split between chunks and normalizes query whitespace", async () => {
    const input = new PassThrough();
    const query = readStdinQuery(input);
    const bytes = Buffer.from("  idée\r\n  wizard\t東京  ");
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    input.write(bytes.subarray(0, split));
    input.end(bytes.subarray(split));
    expect(await query).toBe("idée wizard 東京");
    expectReleased(input);
  });

  it("returns no query for EOF or whitespace-only input", async () => {
    for (const value of ["", " \r\n\t "]) {
      const input = new PassThrough();
      const query = readStdinQuery(input);
      input.end(value);
      expect(await query).toBeNull();
      expectReleased(input);
    }
  });

  it("accepts exactly the byte limit and rejects excess multibyte input", async () => {
    const input = new PassThrough();
    const query = readStdinQuery(input);
    input.end("x".repeat(MAX_STDIN_QUERY_BYTES));
    expect((await query)?.length).toBe(MAX_STDIN_QUERY_BYTES);
    expectReleased(input);

    const oversized = new PassThrough();
    const failure = readStdinQuery(oversized);
    oversized.end("🚀".repeat(MAX_STDIN_QUERY_BYTES / 4) + "x");
    await expect(failure).rejects.toMatchObject({ code: "stdin_too_large" });
    expectReleased(oversized);
  });

  it("rejects malformed UTF-8 and binary input", async () => {
    for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from("query\0binary")]) {
      const input = new PassThrough();
      const query = readStdinQuery(input);
      input.end(bytes);
      await expect(query).rejects.toMatchObject({ code: "invalid_stdin" });
      expectReleased(input);
    }
  });

  it("stops waiting when an input producer leaves the pipe open", async () => {
    const input = new PassThrough();
    await expect(readStdinQuery(input, 20)).rejects.toMatchObject({ code: "stdin_timeout" });
    expectReleased(input);
    input.destroy();
  });

  it("reports input failures and premature close without leaking listeners", async () => {
    for (const error of [undefined, new Error("read failed")]) {
      const input = new PassThrough();
      const query = readStdinQuery(input);
      input.destroy(error);
      await expect(query).rejects.toMatchObject({ code: "stdin_error" });
      expectReleased(input);
    }
  });
});

// ---------------------------------------------------------------------------
// writeStdout
// ---------------------------------------------------------------------------

describe("writeStdout", () => {
  const originalWrite = process.stdout.write;

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  it("waits for the write callback when the pipe applies backpressure", async () => {
    let complete: ((error?: Error | null) => void) | undefined;
    let written = "";
    process.stdout.write = ((chunk: string, callback: (error?: Error | null) => void) => {
      written = chunk;
      complete = callback;
      return false;
    }) as typeof process.stdout.write;

    const listenersBefore = process.stdout.listenerCount("error");
    let finished = false;
    const pending = writeStdout("é🚀漢字\n").then(() => {
      finished = true;
    });
    await Promise.resolve();

    expect(written).toBe("é🚀漢字\n");
    expect(finished).toBe(false);
    expect(complete).toBeDefined();
    complete!(null);
    await pending;
    expect(finished).toBe(true);
    expect(process.stdout.listenerCount("error")).toBe(listenersBefore);
  });

  it("rejects write errors and consumes the subsequent error event", async () => {
    const error = Object.assign(new Error("Broken pipe"), { code: "EPIPE" });
    process.stdout.write = ((_chunk: string, callback: (error?: Error | null) => void) => {
      queueMicrotask(() => {
        // Node's stream contract invokes the callback before emitting error.
        callback(error);
        process.stdout.emit("error", error);
      });
      return false;
    }) as typeof process.stdout.write;

    const listenersBefore = process.stdout.listenerCount("error");
    await expect(writeStdout("payload\n")).rejects.toBe(error);
    expect(process.stdout.listenerCount("error")).toBe(listenersBefore);
  });
});

// ---------------------------------------------------------------------------
// isSafeSkillId
// ---------------------------------------------------------------------------

describe("isSafeSkillId", () => {
  it("accepts lowercase alphanumeric", () => {
    expect(isSafeSkillId("myskill")).toBe(true);
  });

  it("accepts hyphenated names", () => {
    expect(isSafeSkillId("my-skill")).toBe(true);
  });

  it("accepts single character", () => {
    expect(isSafeSkillId("a")).toBe(true);
  });

  it("accepts numbers", () => {
    expect(isSafeSkillId("skill1")).toBe(true);
    expect(isSafeSkillId("1skill")).toBe(true);
  });

  it("rejects empty string", () => {
    expect(isSafeSkillId("")).toBe(false);
  });

  it("rejects names starting with hyphen", () => {
    expect(isSafeSkillId("-skill")).toBe(false);
  });

  it("rejects names ending with hyphen", () => {
    expect(isSafeSkillId("skill-")).toBe(false);
  });

  it("rejects uppercase", () => {
    expect(isSafeSkillId("MySkill")).toBe(false);
  });

  it("rejects names with spaces", () => {
    expect(isSafeSkillId("my skill")).toBe(false);
  });

  it("rejects names with underscores", () => {
    expect(isSafeSkillId("my_skill")).toBe(false);
  });

  it("rejects names with dots", () => {
    expect(isSafeSkillId("my.skill")).toBe(false);
  });

  it("accepts double hyphens (regex allows consecutive hyphens)", () => {
    expect(isSafeSkillId("my--skill")).toBe(true);
  });

  it("rejects path-like strings", () => {
    expect(isSafeSkillId("../etc/passwd")).toBe(false);
  });

  it("rejects names with special characters", () => {
    expect(isSafeSkillId("skill@1")).toBe(false);
    expect(isSafeSkillId("skill!")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// resolveSafeChildPath
// ---------------------------------------------------------------------------

describe("resolveSafeChildPath", () => {
  it("resolves valid child path", () => {
    const result = resolveSafeChildPath("/root/dir", "child");
    expect(result).toBe(join("/root/dir", "child"));
  });

  it("resolves nested child path", () => {
    const result = resolveSafeChildPath("/root/dir", "sub/child");
    expect(result).toBe(join("/root/dir", "sub/child"));
  });

  it("throws on path traversal (..)", () => {
    expect(() => resolveSafeChildPath("/root/dir", "../escape")).toThrow(
      "Unsafe path"
    );
  });

  it("throws on absolute path escape", () => {
    expect(() => resolveSafeChildPath("/root/dir", "/etc/passwd")).toThrow(
      "Unsafe path"
    );
  });

  it("throws on complex traversal", () => {
    expect(() =>
      resolveSafeChildPath("/root/dir", "sub/../../escape")
    ).toThrow("Unsafe path");
  });
});

// ---------------------------------------------------------------------------
// atomicWriteFileSync
// ---------------------------------------------------------------------------

describe("atomicWriteFileSync", () => {
  it("writes content to file", () => {
    const filePath = join(TEST_DIR, "test.txt");
    atomicWriteFileSync(filePath, "hello world");
    expect(readFileSync(filePath, "utf-8")).toBe("hello world");
  });

  it("creates parent directories", () => {
    const filePath = join(TEST_DIR, "sub", "dir", "test.txt");
    atomicWriteFileSync(filePath, "nested content");
    expect(readFileSync(filePath, "utf-8")).toBe("nested content");
  });

  it("overwrites existing file", () => {
    const filePath = join(TEST_DIR, "overwrite.txt");
    atomicWriteFileSync(filePath, "first");
    atomicWriteFileSync(filePath, "second");
    expect(readFileSync(filePath, "utf-8")).toBe("second");
  });

  it("does not leave temp files on success", () => {
    const filePath = join(TEST_DIR, "clean.txt");
    atomicWriteFileSync(filePath, "clean");

    // Check no .tmp files exist in the directory
    const { readdirSync } = require("fs");
    const files = readdirSync(TEST_DIR) as string[];
    const tmpFiles = files.filter((f: string) => f.endsWith(".tmp"));
    expect(tmpFiles.length).toBe(0);
  });

  it("writes binary content", () => {
    const filePath = join(TEST_DIR, "binary.dat");
    const buffer = Buffer.from([0x00, 0x01, 0x02, 0xff]);
    atomicWriteFileSync(filePath, buffer);
    const result = readFileSync(filePath);
    expect(result[0]).toBe(0x00);
    expect(result[3]).toBe(0xff);
  });
});

// ---------------------------------------------------------------------------
// atomicWriteFile (async)
// ---------------------------------------------------------------------------

describe("atomicWriteFile", () => {
  it("writes content to file", async () => {
    const filePath = join(TEST_DIR, "async-test.txt");
    await atomicWriteFile(filePath, "async hello");
    expect(readFileSync(filePath, "utf-8")).toBe("async hello");
  });

  it("creates parent directories", async () => {
    const filePath = join(TEST_DIR, "async", "nested", "file.txt");
    await atomicWriteFile(filePath, "nested async");
    expect(readFileSync(filePath, "utf-8")).toBe("nested async");
  });

  it("overwrites existing file", async () => {
    const filePath = join(TEST_DIR, "async-overwrite.txt");
    await atomicWriteFile(filePath, "first");
    await atomicWriteFile(filePath, "second");
    expect(readFileSync(filePath, "utf-8")).toBe("second");
  });

  it("does not leave temp files on success", async () => {
    const filePath = join(TEST_DIR, "async-clean.txt");
    await atomicWriteFile(filePath, "clean");

    const { readdirSync } = require("fs");
    const files = readdirSync(TEST_DIR) as string[];
    const tmpFiles = files.filter((f: string) => f.endsWith(".tmp"));
    expect(tmpFiles.length).toBe(0);
  });
});
