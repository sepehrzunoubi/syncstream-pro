import type { Redis } from "@upstash/redis";

/** Upstash's limit applies to each request, including its JSON envelope. */
const PART_LENGTH = 750_000;

export async function writeRedisParts(redis: Redis, key: string, version: string, data: string, ttl: number): Promise<number> {
  const count = Math.ceil(data.length / PART_LENGTH);
  for (let index = 0; index < count; index++) {
    const value = data.slice(index * PART_LENGTH, (index + 1) * PART_LENGTH);
    // Await each part separately so auto-pipelining does not combine large writes.
    await redis.multi().hset(key, { [`${version}:${index}`]: { value } }).expire(key, ttl).exec();
  }
  return count;
}

export async function readRedisParts(redis: Redis, key: string, version: string, count: number): Promise<string | null> {
  const values: string[] = [];
  for (let index = 0; index < count; index++) {
    const part = await redis.hget<{ value: string }>(key, `${version}:${index}`);
    if (typeof part?.value !== "string") return null;
    values.push(part.value);
  }
  return values.join("");
}
