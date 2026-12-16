/**
 * Durable storage for training traces: Cloudflare R2 (S3-compatible).
 *
 * The api's disk is only a buffer: a trace is written to TRACES_DIR first and uploaded to R2 right
 * away. The copy on disk is deleted after 7 days; before deleting it's checked to be in R2 and
 * uploaded then if not (so a trace isn't lost if the upload failed earlier). Without R2 the old
 * behavior: traces stay on disk only and are deleted after 7 days.
 *
 * Key: traces/<repoId>/<runId>.jsonl ("manual" without a repository). Keying by repository lets all
 * of a repository's traces be deleted with one prefix when the customer opts out of training.
 */
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { env } from "./env";

let client: S3Client | null = null;

export const traceStoreEnabled = () =>
  Boolean(env.r2.bucket && env.r2.accessKeyId && env.r2.secretAccessKey && env.r2.endpoint);

function s3(): S3Client {
  client ??= new S3Client({
    region: "auto",
    endpoint: env.r2.endpoint,
    credentials: { accessKeyId: env.r2.accessKeyId, secretAccessKey: env.r2.secretAccessKey },
    // R2 accepts both styles; local S3 emulators (tests) need path style
    forcePathStyle: true,
  });
  return client;
}

export const traceKey = (repoId: number | null | undefined, runId: string) =>
  `traces/${repoId ?? "manual"}/${runId}.jsonl`;

const repoPrefix = (repoId: number) => `traces/${repoId}/`;

export async function putTrace(key: string, body: string): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: env.r2.bucket,
      Key: key,
      Body: body,
      ContentType: "application/x-ndjson",
    }),
  );
}

export async function traceExists(key: string): Promise<boolean> {
  try {
    await s3().send(new HeadObjectCommand({ Bucket: env.r2.bucket, Key: key }));
    return true;
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (status === 404) return false;
    throw err;
  }
}

/** All keys under a prefix (page by page). */
export async function listTraceKeys(prefix = "traces/"): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3().send(
      new ListObjectsV2Command({ Bucket: env.r2.bucket, Prefix: prefix, ContinuationToken: token }),
    );
    for (const o of page.Contents ?? []) if (o.Key) keys.push(o.Key);
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return keys;
}

export async function getTrace(key: string): Promise<string> {
  const out = await s3().send(new GetObjectCommand({ Bucket: env.r2.bucket, Key: key }));
  return (await out.Body?.transformToString("utf8")) ?? "";
}

/** Deletes all of a repository's traces in R2; returns the count deleted (for data deletion requests). */
export async function deleteRepoTracesRemote(repoId: number): Promise<number> {
  const keys = await listTraceKeys(repoPrefix(repoId));
  for (let i = 0; i < keys.length; i += 1000) {
    await s3().send(
      new DeleteObjectsCommand({
        Bucket: env.r2.bucket,
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
      }),
    );
  }
  return keys.length;
}
