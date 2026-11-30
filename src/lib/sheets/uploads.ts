import { Redis } from "@upstash/redis";
import { randomBytes } from "node:crypto";
import { readRedisParts, writeRedisParts } from "../redis-parts";
import { MAX_XLSX_BYTES } from "./xlsx";

export const SHEET_UPLOAD_PART_BYTES = 4_000_000;
export const MAX_SHEET_UPLOAD_PARTS = Math.ceil(MAX_XLSX_BYTES / SHEET_UPLOAD_PART_BYTES);
const TTL = 60 * 60;

interface UploadMeta {
  userId: string;
  name: string;
  count: number;
}

interface PartRecord {
  version: string;
  count: number;
}

interface MemoryUpload {
  meta: UploadMeta;
  parts: Map<number, Uint8Array>;
  expires: number;
}

interface UploadInput {
  userId: string;
  uploadId: string | null;
  name: string;
  part: number;
  count: number;
  bytes: Uint8Array;
}

const uploads = new Map<string, MemoryUpload>();
let redisClient: Redis | null = null;

function uploadRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  return url && token ? (redisClient ??= new Redis({ url, token })) : null;
}

const uploadId = () => randomBytes(18).toString("base64url");
export const isSheetUploadId = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{24}$/.test(value);
const keyOf = (id: string) => "sheet-upload:" + id;
const partKey = (part: number) => "part:" + part;
const owned = (meta: UploadMeta | null, userId: string) => meta?.userId === userId;

function expireUploads(): void {
  const now = Date.now();
  for (const [id, upload] of uploads) {
    if (upload.expires <= now) uploads.delete(id);
  }
}

export async function saveSheetUpload(input: UploadInput, redis = uploadRedis()): Promise<string | null> {
  const { bytes, userId, name, count, part } = input;
  const id = input.uploadId ?? uploadId();
  const fresh = !input.uploadId;
  if (!redis) {
    expireUploads();
    const upload = fresh ? { meta: { userId, name, count }, parts: new Map<number, Uint8Array>(), expires: 0 } : uploads.get(id);
    if (!upload || !owned(upload.meta, userId) || upload.meta.count !== count) return null;
    if (!upload.parts.has(part)) upload.parts.set(part, bytes);
    upload.expires = Date.now() + TTL * 1_000;
    uploads.set(id, upload);
    return id;
  }

  const key = keyOf(id);
  if (fresh) {
    await redis.multi().hset(key, { meta: { userId, name, count } }).expire(key, TTL).exec();
  } else {
    const meta = await redis.hget<UploadMeta>(key, "meta");
    if (!meta || !owned(meta, userId) || meta.count !== count) return null;
    if (await redis.hexists(key, partKey(part))) return id;
  }
  const version = uploadId();
  const fragments = await writeRedisParts(redis, key, version, Buffer.from(bytes).toString("base64"), TTL);
  // Publish a complete part only after every fragment is stored. A retry cannot replace it.
  await redis.hsetnx(key, partKey(part), { version, count: fragments });
  return id;
}

export async function loadSheetUpload(userId: string, id: string, redis = uploadRedis()): Promise<{ bytes: Uint8Array; name: string } | null> {
  if (!isSheetUploadId(id)) return null;
  const chunks: Uint8Array[] = [];
  let name: string;
  if (!redis) {
    expireUploads();
    const upload = uploads.get(id);
    if (!upload || !owned(upload.meta, userId)) return null;
    name = upload.meta.name;
    for (let i = 0; i < upload.meta.count; i++) {
      const data = upload.parts.get(i);
      if (!data) return null;
      chunks.push(data);
    }
  } else {
    const key = keyOf(id);
    const meta = await redis.hget<UploadMeta>(key, "meta");
    if (!meta || !owned(meta, userId)) return null;
    name = meta.name;
    for (let i = 0; i < meta.count; i++) {
      const part = await redis.hget<PartRecord>(key, partKey(i));
      if (!part) return null;
      const data = await readRedisParts(redis, key, part.version, part.count);
      if (!data) return null;
      chunks.push(Buffer.from(data, "base64"));
    }
  }
  return { bytes: Buffer.concat(chunks), name };
}
