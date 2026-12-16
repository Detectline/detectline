/**
 * A crashed run's partial video. Playwright writes the video to disk piece by piece with ffmpeg; when the
 * process dies the end of the file (duration and index info) is missing. A browser plays such a file but
 * doesn't know its duration and can't seek. Repackaging it with Playwright's own ffmpeg (`-c copy`, no
 * re-encoding) restores the duration and index.
 *
 * Fail-open: if ffmpeg can't be found or fails, the partial file is used as is.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const REPAIR_TIMEOUT_MS = 30_000;
/** The longest wait for ffmpeg to close the file (until its size stops changing). */
const SETTLE_MS = 3_000;
const SETTLE_POLL_MS = 250;

const sizeOf = (file: string) =>
  stat(file).then(
    (s) => s.size,
    () => 0,
  );

/**
 * Waits until the file's size settles. When the run process dies on its own (on Windows ffmpeg detaches from
 * the process tree) ffmpeg sees its input end and writes the last frames.
 */
async function settle(file: string, maxMs: number): Promise<number> {
  const until = Date.now() + maxMs;
  let last = await sizeOf(file);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, SETTLE_POLL_MS));
    const size = await sizeOf(file);
    if (size > 0 && size === last) return size;
    last = size;
  }
  return last;
}

/** Playwright's browsers folder (PLAYWRIGHT_BROWSERS_PATH or the default cache). */
function browsersDir(): string {
  const custom = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (custom && custom !== "0") return custom;
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
      "ms-playwright",
    );
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  }
  return path.join(
    process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"),
    "ms-playwright",
  );
}

const FFMPEG_NAME: Record<string, string> = {
  linux: "ffmpeg-linux",
  darwin: "ffmpeg-mac",
  win32: "ffmpeg-win64.exe",
};

/** The ffmpeg Playwright downloaded (newest version); undefined if none. */
export function findFfmpeg(dir = browsersDir()): string | undefined {
  const name = FFMPEG_NAME[process.platform];
  if (!name) return undefined;
  try {
    const revisions = readdirSync(dir)
      .filter((d) => /^ffmpeg-\d+$/.test(d))
      .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
    for (const revision of revisions) {
      const file = path.join(dir, revision, name);
      if (existsSync(file)) return file;
    }
  } catch {
    // No folder
  }
  return undefined;
}

/**
 * Repackages the partial video and returns the new file's path (the old one is deleted). If it fails the old
 * file stays and its path is returned; undefined if the file is missing or empty.
 */
export async function repairVideo(
  file: string,
  ffmpeg = findFfmpeg(),
  settleMs = SETTLE_MS,
): Promise<string | undefined> {
  const size = await settle(file, settleMs);
  if (size === 0) return undefined;
  if (!ffmpeg) return file;
  const out = file.replace(/(\.webm)?$/, ".repaired.webm");
  const ok = await new Promise<boolean>((resolve) => {
    execFile(
      ffmpeg,
      ["-loglevel", "error", "-y", "-i", file, "-c", "copy", out],
      { timeout: REPAIR_TIMEOUT_MS, windowsHide: true },
      // On a partial file ffmpeg says "File ended prematurely" but the exit code is 0
      (err) => resolve(!err),
    );
  });
  const outSize = ok ? await sizeOf(out) : 0;
  if (outSize === 0) {
    await rm(out, { force: true }).catch(() => {});
    return file;
  }
  await rm(file, { force: true }).catch(() => {});
  return out;
}
