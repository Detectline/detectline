/**
 * Daily database backup to Cloudflare R2.
 *
 * Once a day (BACKUP_HOUR_UTC, default 00:00 UTC) the api takes a compressed dump with pg_dump
 * (custom format, restored with pg_restore) and uploads it to R2 under the `backups/db/` prefix.
 * Backups older than BACKUP_RETENTION_DAYS (default 30) are deleted. Even with several api
 * replicas the backup is taken once, thanks to a Redis lock.
 *
 * The dump is written to a temporary file first, then uploaded; the file is always deleted. The
 * password isn't put on the command line (PGPASSWORD). If a backup fails it's retried an hour later;
 * a backup older than 26 hours raises a monitor alert (monitor.ts).
 *
 * No backup is taken if R2 isn't configured or BACKUP_ENABLED=false.
 */
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { FastifyBaseLogger } from "fastify";
import { env } from "./env";
import { redis } from "./redis";

export const BACKUP_PREFIX = "backups/db/";
const LAST_OK_KEY = "detectline:backup:last-ok";
const LOCK_KEY = "detectline:backup:lock";
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
/** A backup older than this many hours counts as "overdue" (monitor alert). */
export const BACKUP_STALE_HOURS = 26;

let client: S3Client | null = null;

const bucket = () => env.backup.bucket || env.r2.bucket;
// A separate key is used if one is given for backups (a token scoped to the backup bucket only)
const keys = () =>
  env.backup.accessKeyId && env.backup.secretAccessKey
    ? { accessKeyId: env.backup.accessKeyId, secretAccessKey: env.backup.secretAccessKey }
    : { accessKeyId: env.r2.accessKeyId, secretAccessKey: env.r2.secretAccessKey };

export const backupEnabled = () =>
  env.backup.enabled &&
  Boolean(bucket() && keys().accessKeyId && keys().secretAccessKey && env.r2.endpoint);

function s3(): S3Client {
  client ??= new S3Client({
    region: "auto",
    endpoint: env.r2.endpoint,
    credentials: keys(),
    forcePathStyle: true,
  });
  return client;
}

/** backups/db/db-2026-11-22T00-00-05Z.dump */
export const backupKey = (at: Date) =>
  `${BACKUP_PREFIX}db-${at
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/:/g, "-")}.dump`;

/** pg_dump connection info: the password is passed through an environment variable, not the command line. */
export function pgDumpArgs(databaseUrl: string, file: string) {
  const u = new URL(databaseUrl);
  const args = [
    "--format=custom",
    "--compress=6",
    "--no-owner",
    "--no-privileges",
    `--file=${file}`,
    `--host=${u.hostname}`,
    `--port=${u.port || "5432"}`,
    `--username=${decodeURIComponent(u.username)}`,
    `--dbname=${decodeURIComponent(u.pathname.replace(/^\//, ""))}`,
  ];
  const sslmode = u.searchParams.get("sslmode");
  return {
    args,
    env: {
      PGPASSWORD: decodeURIComponent(u.password),
      ...(sslmode ? { PGSSLMODE: sslmode } : {}),
    },
  };
}

function runPgDump(file: string): Promise<void> {
  const { args, env: pgEnv } = pgDumpArgs(env.databaseUrl, file);
  return new Promise((resolve, reject) => {
    const child = spawn(env.backup.pgDumpPath, args, {
      env: { ...process.env, ...pgEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`pg_dump exited with ${code}: ${stderr.trim()}`)),
    );
  });
}

export interface BackupInfo {
  key: string;
  bytes: number;
  at: Date;
}

/** Backups, newest first. */
export async function listBackups(): Promise<BackupInfo[]> {
  const out: BackupInfo[] = [];
  let token: string | undefined;
  do {
    const res = await s3().send(
      new ListObjectsV2Command({
        Bucket: bucket(),
        Prefix: BACKUP_PREFIX,
        ContinuationToken: token,
      }),
    );
    for (const o of res.Contents ?? []) {
      if (o.Key && o.LastModified) {
        out.push({ key: o.Key, bytes: o.Size ?? 0, at: o.LastModified });
      }
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out.sort((a, b) => b.at.getTime() - a.at.getTime());
}

/** Deletes backups past the retention period; the newest backup is never deleted. */
export async function pruneBackups(now = new Date()): Promise<number> {
  const cutoff = now.getTime() - env.backup.retentionDays * 24 * 60 * 60 * 1000;
  const [newest, ...rest] = await listBackups();
  if (!newest) return 0;
  const old = rest.filter((b) => b.at.getTime() < cutoff);
  for (let i = 0; i < old.length; i += 1000) {
    await s3().send(
      new DeleteObjectsCommand({
        Bucket: bucket(),
        Delete: { Objects: old.slice(i, i + 1000).map((b) => ({ Key: b.key })) },
      }),
    );
  }
  return old.length;
}

/** Takes and uploads a backup now; cleans up old backups. */
export async function runBackup(now = new Date()): Promise<BackupInfo & { pruned: number }> {
  const dir = await mkdtemp(path.join(tmpdir(), "dl-backup-"));
  const file = path.join(dir, "db.dump");
  try {
    await runPgDump(file);
    const { size } = await stat(file);
    if (size === 0) throw new Error("pg_dump produced an empty file");
    const key = backupKey(now);
    await s3().send(
      new PutObjectCommand({
        Bucket: bucket(),
        Key: key,
        Body: createReadStream(file),
        ContentLength: size,
        ContentType: "application/octet-stream",
      }),
    );
    const pruned = await pruneBackups(now);
    return { key, bytes: size, at: now, pruned };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Downloads a backup to a local file (for restoring; scripts/db-backup.ts). */
export async function downloadBackup(key: string): Promise<NodeJS.ReadableStream> {
  const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  return res.Body as NodeJS.ReadableStream;
}

/** Time of the last successful backup: Redis first, otherwise the newest backup in R2. */
export async function lastBackupAt(): Promise<Date | null> {
  const cached = await redis.get(LAST_OK_KEY).catch(() => null);
  if (cached) return new Date(cached);
  const [newest] = await listBackups();
  if (newest) await redis.set(LAST_OK_KEY, newest.at.toISOString()).catch(() => {});
  return newest?.at ?? null;
}

/**
 * Is a backup due: the last backup is older than 24 hours and either we're at the configured hour
 * or the last backup is over 25 hours old (a missed day is made up right away). Right away if there's none.
 */
export function backupDue(now: Date, last: Date | null, hourUtc: number): boolean {
  if (!last) return true;
  const age = now.getTime() - last.getTime();
  const hours = age / (60 * 60 * 1000);
  if (hours < 23) return false;
  return now.getUTCHours() === hourUtc || hours >= 25;
}

/** Every 10 minutes checks whether a backup is due; if so, the replica holding the lock takes it. */
export function startBackupSchedule(log: FastifyBaseLogger): () => void {
  if (!backupEnabled()) {
    log.info("Database backup is off (R2 not configured or BACKUP_ENABLED=false)");
    return () => {};
  }
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = new Date();
      if (!backupDue(now, await lastBackupAt(), env.backup.hourUtc)) return;
      // Lock: one replica backs up at a time; on failure the lock stays for an hour (retry)
      const locked = await redis.set(LOCK_KEY, now.toISOString(), "EX", 60 * 60, "NX");
      if (!locked) return;
      try {
        const b = await runBackup(now);
        await redis.set(LAST_OK_KEY, b.at.toISOString());
        await redis.del(LOCK_KEY);
        log.info(
          { key: b.key, bytes: b.bytes, pruned: b.pruned },
          "Database backup uploaded to R2",
        );
      } catch (err) {
        log.error({ err }, "Database backup failed; will retry in an hour");
      }
    } catch (err) {
      log.error({ err }, "Backup scheduler error");
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, CHECK_INTERVAL_MS);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
