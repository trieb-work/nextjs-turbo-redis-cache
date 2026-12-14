import { onTestFinished } from 'vitest';
import RedisStringsHandler from '../../src/RedisStringsHandler';

export async function createTagHandler(
  redisUrl: string,
  keyPrefix: string,
  revalidatedTagsMaxAgeMs?: number,
) {
  const handler = new RedisStringsHandler({
    redisUrl,
    database: 0,
    keyPrefix,
    avgResyncIntervalMs: 0,
    redisGetDeduplication: false,
    revalidatedTagsMaxAgeMs,
  });
  const client = handler['client'];
  const tags = handler['revalidatedTagsMap'];
  const maps = [
    tags,
    handler['sharedTagsMap'],
    handler['inMemoryDeduplicationCache'],
  ];
  onTestFinished(async () => {
    const clients = [client, ...maps.map((map) => map['subscriberClient'])];
    await Promise.all(clients.map((c) => c.isOpen && c.disconnect()));
  });
  await Promise.all(maps.map((map) => map.waitUntilReady()));
  return { handler, tags, client };
}
