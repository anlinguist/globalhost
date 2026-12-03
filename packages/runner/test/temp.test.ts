import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { removeTemp } from "../src/temp.js";

const rmMock = vi.hoisted(() => ({ impl: null as null | ((...args: unknown[]) => Promise<void>), calls: [] as unknown[][] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      rmMock.calls.push(args);
      return rmMock.impl ? rmMock.impl(...args) : real.rm(...args);
    },
  };
});

afterEach(() => {
  rmMock.impl = null;
  rmMock.calls = [];
});

describe("removeTemp", () => {
  it("removes a directory tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runner-temp-"));
    mkdirSync(join(dir, "repo.git", "objects"), { recursive: true });
    writeFileSync(join(dir, "repo.git", "objects", "x"), "x");
    await removeTemp(dir);
    expect(existsSync(dir)).toBe(false);
  });

  it("asks rm to retry transient errors", async () => {
    await removeTemp(join(tmpdir(), "runner-temp-missing-xyz"));
    expect(rmMock.calls[0]?.[1]).toEqual({ recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it("swallows ENOTEMPTY after the retries and warns with the code only", async () => {
    rmMock.impl = async () => {
      throw Object.assign(new Error("ENOTEMPTY: directory not empty, rmdir '/tmp/globalhost-run-x/repo.git'"), { code: "ENOTEMPTY" });
    };
    const warn = vi.fn();
    await expect(removeTemp("/tmp/globalhost-run-x", { warn })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toEqual({ level: "warn", msg: "temp dir cleanup failed; left in place", code: "ENOTEMPTY" });
  });

  it("swallows a non-errno throw and a throwing logger", async () => {
    rmMock.impl = async () => {
      throw new Error("boom");
    };
    await expect(
      removeTemp("/tmp/globalhost-run-y", {
        warn: () => {
          throw new Error("logger down");
        },
      }),
    ).resolves.toBeUndefined();
  });
});
