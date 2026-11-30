import assert from "node:assert/strict";
import { test } from "node:test";
import type { Redis } from "@upstash/redis";
import { readRedisParts, writeRedisParts } from "./redis-parts";

test("a large sheet payload stays below Redis's request limit and reads back in order", async () => {
  const hash = new Map<string, { value: string }>();
  const ttlValues: number[] = [];
  const key = "sheet-plan";
  const fake = {
    multi() {
      const updates: [string, { value: string }][] = [];
      const transaction = {
        hset(name: string, fields: Record<string, { value: string }>) {
          assert.equal(name, key);
          assert.ok(JSON.stringify(fields).length < 950_000);
          updates.push(...Object.entries(fields));
          return transaction;
        },
        expire(name: string, ttl: number) {
          assert.equal(name, key);
          ttlValues.push(ttl);
          return transaction;
        },
        async exec() {
          for (const [field, value] of updates) hash.set(field, value);
        },
      };
      return transaction;
    },
    async hget(name: string, field: string) {
      assert.equal(name, key);
      return hash.get(field) ?? null;
    },
  } as unknown as Redis;

  const sample = "abc123".repeat(350_000);
  const count = await writeRedisParts(fake, key, "v1", sample, 60);
  assert.equal(count, 3);
  assert.deepEqual(ttlValues, [60, 60, 60]);
  assert.equal(await readRedisParts(fake, key, "v1", count), sample);
  hash.delete("v1:1");
  assert.equal(await readRedisParts(fake, key, "v1", count), null);
});
