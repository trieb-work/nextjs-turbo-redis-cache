// SyncedMap.ts
import { Client, redisErrorHandler } from './RedisStringsHandler';
import { debugVerbose, debug } from './utils/debug';
import { shouldDeferRedisConnection } from './utils/redisConnection';

type CustomizedSync = {
  withoutRedisHashmap?: boolean;
  withoutSetSync?: boolean;
  /**
   * Skip SCAN-based orphan cleanup. Required for maps whose keys are not Redis
   * string keys (tag manifests). Otherwise startup/resync HDELs every tag.
   */
  withoutOrphanCleanup?: boolean;
};

type SyncedMapOptions = {
  client: Client;
  keyPrefix: string;
  redisKey: string; // Redis Hash key
  database: number;
  querySize: number;
  filterKeys: (key: string) => boolean;
  resyncIntervalMs?: number;
  customizedSync?: CustomizedSync;
};

export type SyncMessage<V> =
  | { type: 'insert'; key: string; value: V }
  | { type: 'delete'; keys: string[] }
  | { type: 'expire'; entries: [string, number][] };

const EXPIRE_TAGS = `
local removed = {}
for i = 2, #ARGV, 2 do
  local tag, timestamp = ARGV[i], ARGV[i + 1]
  if redis.call('HGET', KEYS[1], tag) == timestamp then
    redis.call('HDEL', KEYS[1], tag)
    removed[#removed + 1] = {tag, tonumber(timestamp)}
  end
end
if #removed > 0 then
  redis.call('PUBLISH', ARGV[1], cjson.encode({type = 'expire', entries = removed}))
end
return #removed
`;

const SYNC_CHANNEL_SUFFIX = ':sync-channel:';
export class SyncedMap<V> {
  private client: Client;
  private subscriberClient: Client;
  private map: Map<string, V>;
  private keyPrefix: string;
  private syncChannel: string;
  private redisKey: string;
  private database: number;
  private querySize: number;
  private filterKeys: (key: string) => boolean;
  private resyncIntervalMs?: number;
  private customizedSync?: CustomizedSync;

  private setupLock: Promise<void>;
  private setupLockResolve!: () => void;
  private isReconnecting = false;

  constructor(options: SyncedMapOptions) {
    this.client = options.client;
    this.keyPrefix = options.keyPrefix;
    this.redisKey = options.redisKey;
    this.syncChannel = `${options.keyPrefix}${SYNC_CHANNEL_SUFFIX}${options.redisKey}`;
    this.database = options.database;
    this.querySize = options.querySize;
    this.filterKeys = options.filterKeys;
    this.resyncIntervalMs = options.resyncIntervalMs;
    this.customizedSync = options.customizedSync;

    this.map = new Map<string, V>();
    this.subscriberClient = this.client.duplicate();
    this.setupLock = new Promise<void>((resolve) => {
      this.setupLockResolve = resolve;
    });

    this.setup().catch((error) => {
      console.error('Failed to setup SyncedMap:', error);
      throw error;
    });
  }

  private async setup() {
    if (shouldDeferRedisConnection()) {
      this.setupLockResolve();
      return;
    }

    let setupPromises: Promise<void>[] = [];
    if (!this.customizedSync?.withoutRedisHashmap) {
      setupPromises.push(this.initialSync());
      this.setupPeriodicResync();
    }
    setupPromises.push(this.setupPubSub());
    await Promise.all(setupPromises);
    this.setupLockResolve();
  }

  private async initialSync() {
    // Redis cursors are opaque uint64 strings. redis@4's hScan() coerces them
    // through Number(), which loses precision above 2^53-1 and can loop forever
    // on large keyspaces (see issue #97). Bypass with sendCommand until redis ^5,
    // where SCAN/HSCAN keep cursor as a string.
    let cursor = '0';

    try {
      do {
        const [nextCursor, tuples] = (await redisErrorHandler(
          'SyncedMap.initialSync(), operation: HSCAN ' +
            this.keyPrefix +
            this.redisKey,
          this.client.sendCommand([
            'HSCAN',
            this.keyPrefix + this.redisKey,
            cursor,
            'COUNT',
            String(this.querySize),
          ]),
        )) as [string, string[]];
        for (let i = 0; i < tuples.length; i += 2) {
          const field = tuples[i];
          if (this.filterKeys(field)) {
            this.map.set(field, JSON.parse(tuples[i + 1]));
          }
        }
        cursor = nextCursor;
      } while (cursor !== '0');

      // sharedTagsMap keys are cache keys (Redis strings). Tag-manifest maps
      // use tag names as hash fields — those never appear in SCAN.
      if (!this.customizedSync?.withoutOrphanCleanup) {
        await this.cleanupKeysNotInRedis();
      }
    } catch (error) {
      console.error('Error during initial sync:', error);
      throw error;
    }
  }

  private async cleanupKeysNotInRedis() {
    // Same uint64 cursor issue as initialSync(); sendCommand until redis ^5.
    let cursor = '0';
    let remoteKeys: string[] = [];
    try {
      do {
        const [nextCursor, keys] = (await redisErrorHandler(
          'SyncedMap.cleanupKeysNotInRedis(), operation: SCAN ' +
            this.keyPrefix,
          this.client.sendCommand([
            'SCAN',
            cursor,
            'MATCH',
            `${this.keyPrefix}*`,
            'COUNT',
            String(this.querySize),
          ]),
        )) as [string, string[]];
        remoteKeys = remoteKeys.concat(keys);
        cursor = nextCursor;
      } while (cursor !== '0');

      const remoteKeysSet = new Set(
        remoteKeys.map((key) => key.substring(this.keyPrefix.length)),
      );

      const keysToDelete: string[] = [];
      for (const key of this.map.keys()) {
        const keyStr = key as unknown as string;
        if (!remoteKeysSet.has(keyStr) && this.filterKeys(keyStr)) {
          keysToDelete.push(keyStr);
        }
      }

      if (keysToDelete.length > 0) {
        await this.delete(keysToDelete);
      }
    } catch (error) {
      console.error('Error during cleanup of keys not in Redis:', error);
      throw error;
    }
  }

  private setupPeriodicResync() {
    if (this.resyncIntervalMs && this.resyncIntervalMs > 0) {
      setInterval(() => {
        this.initialSync().catch((error) => {
          console.error('Error during periodic resync:', error);
        });
      }, this.resyncIntervalMs);
    }
  }

  private async setupPubSub() {
    const syncHandler = async (message: string) => {
      let syncMessage: SyncMessage<V> = JSON.parse(message);
      if (syncMessage.type === 'expire') {
        const keys = [];
        for (const [tag, timestamp] of syncMessage.entries) {
          if (this.map.get(tag) === timestamp) keys.push(tag);
        }
        syncMessage = { type: 'delete', keys };
      }
      if (syncMessage.type === 'insert') {
        if (syncMessage.key !== undefined && syncMessage.value !== undefined) {
          this.map.set(syncMessage.key, syncMessage.value);
        }
      } else if (syncMessage.type === 'delete') {
        if (syncMessage.keys) {
          for (const key of syncMessage.keys) {
            this.map.delete(key);
          }
        }
      }
    };

    const keyEventHandler = async (key: string, message: string) => {
      debug(
        'yellow',
        'SyncedMap.keyEventHandler() called with message',
        this.redisKey,
        message,
        key,
      );
      // const key = message;
      if (key.startsWith(this.keyPrefix)) {
        const keyInMap = key.substring(this.keyPrefix.length);
        if (this.filterKeys(keyInMap)) {
          debugVerbose(
            'SyncedMap.keyEventHandler() key matches filter and will be deleted',
            this.redisKey,
            message,
            key,
          );
          await this.delete(keyInMap, true);
        }
      } else {
        debugVerbose(
          'SyncedMap.keyEventHandler() key does not have prefix',
          this.redisKey,
          message,
          key,
        );
      }
    };

    try {
      // Attach error handler BEFORE subscribing so that errors during
      // subscribe or after connection loss are always caught and trigger
      // a reconnection. Previously this was attached after the subscribe()
      // calls, which meant if subscribe threw during an outage the handler
      // was never attached and the subscriber was permanently dead.
      this.subscriberClient.on('error', async (err) => {
        console.error('Subscriber client error:', err);
        await this.reconnectSubscriber();
      });

      const connectIfNeeded = async () => {
        // Avoid overlapping connect() calls which can lead to
        // "Socket already opened" errors when a connect is already in progress
        // or the socket is still open.
        if (!this.subscriberClient.isOpen && !this.subscriberClient.isReady) {
          await this.subscriberClient.connect();
        }
      };

      await connectIfNeeded().catch(async (error) => {
        console.error('Failed to connect subscriber client. Retrying...');
        try {
          await connectIfNeeded();
        } catch (err) {
          console.error('Failed to connect subscriber client.', err);
          throw err;
        }
        // keep original error in logs for context
        void error;
      });

      // Check if keyspace event configuration is set correctly
      if (
        (process.env.SKIP_KEYSPACE_CONFIG_CHECK || '').toUpperCase() !== 'TRUE'
      ) {
        const keyspaceEventConfig = (
          await this.subscriberClient.configGet('notify-keyspace-events')
        )?.['notify-keyspace-events'];
        if (!keyspaceEventConfig.includes('E')) {
          throw new Error(
            'Keyspace event configuration is set to "' +
              keyspaceEventConfig +
              " but has to include 'E' for Keyevent events, " +
              'published with __keyevent@<db>__ prefix. We recommend to set it to ' +
              "'Exe' like so `redis-cli -h localhost config set notify-keyspace-events Exe`",
          );
        }
        if (
          !keyspaceEventConfig.includes('A') &&
          !(
            keyspaceEventConfig.includes('x') &&
            keyspaceEventConfig.includes('e')
          )
        ) {
          throw new Error(
            'Keyspace event configuration is set to "' +
              keyspaceEventConfig +
              " but has to include 'A' or 'x' and 'e' for expired and " +
              'evicted events. We recommend to set it to ' +
              "'Exe' like so `redis-cli -h localhost config set notify-keyspace-events Exe`",
          );
        }
      }

      await Promise.all([
        // We use a custom channel for insert/delete For the following reason:
        // With custom channel we can delete multiple entries in one message. If we would listen to unlink / del we
        // could get thousands of messages for one revalidateTag (For example revalidateTag("algolia") would send an enormous amount of network packages)
        // Also we can send the value in the message for insert
        this.subscriberClient.subscribe(this.syncChannel, syncHandler),
        // Subscribe to Redis keyevent notifications for evicted and expired keys
        this.subscriberClient.subscribe(
          `__keyevent@${this.database}__:evicted`,
          keyEventHandler,
        ),
        this.subscriberClient.subscribe(
          `__keyevent@${this.database}__:expired`,
          keyEventHandler,
        ),
      ]);
    } catch (error) {
      console.error('Error setting up pub/sub client:', error);
      throw error;
    }
  }

  /**
   * Reconnect the subscriber client with exponential backoff.
   * Guarded by `isReconnecting` to prevent concurrent reconnection
   * attempts when multiple error events fire during an outage.
   * Retries indefinitely (with capped delay) so the subscriber
   * eventually recovers once Redis is available again.
   */
  private async reconnectSubscriber(): Promise<void> {
    if (this.isReconnecting) return;
    this.isReconnecting = true;

    try {
      let attempt = 0;
      while (true) {
        try {
          // Forcibly tear down the old subscriber so its internal reconnect
          // loop cannot come back to life once Redis recovers. `quit()` waits
          // for the server and can silently fail during an outage, leaving a
          // zombie client that still fires our error handler. Remove that
          // handler first so a delayed error from the old socket cannot tear
          // down the replacement subscriber we are about to create.
          try {
            this.subscriberClient.removeAllListeners('error');
            await this.subscriberClient.disconnect();
          } catch {
            // expected during outage
          }
          // Create a fresh subscriber client
          this.subscriberClient = this.client.duplicate();
          await this.setupPubSub();
          return; // success
        } catch (error) {
          const delay = Math.min(
            500 * Math.pow(2, Math.min(attempt, 5)),
            10_000,
          );
          attempt++;
          console.error(
            `Subscriber reconnect attempt ${attempt} failed, retrying in ${delay}ms`,
            error,
          );
          await new Promise((r) => setTimeout(r, delay));
        }
      }
    } finally {
      this.isReconnecting = false;
    }
  }

  public async waitUntilReady() {
    await this.setupLock;
  }

  public get(key: string): V | undefined {
    debugVerbose(
      'SyncedMap.get() called with key',
      key,
      JSON.stringify(this.map.get(key))?.substring(0, 100),
    );
    return this.map.get(key);
  }

  public async set(key: string, value: V): Promise<void> {
    debugVerbose(
      'SyncedMap.set() called with key',
      key,
      JSON.stringify(value)?.substring(0, 100),
    );
    this.map.set(key, value);
    const operations = [];

    // This is needed if we only want to sync delete commands. This is especially useful for non serializable data like a promise map
    if (this.customizedSync?.withoutSetSync) {
      return;
    }
    if (!this.customizedSync?.withoutRedisHashmap) {
      operations.push(
        redisErrorHandler(
          'SyncedMap.set(), operation: hSet ' +
            this.syncChannel +
            ' ' +
            this.keyPrefix +
            ' ' +
            key,
          this.client.hSet(
            this.keyPrefix + this.redisKey,
            key as unknown as string,
            JSON.stringify(value),
          ),
        ),
      );
    }

    const insertMessage: SyncMessage<V> = {
      type: 'insert',
      key: key as unknown as string,
      value,
    };
    operations.push(
      redisErrorHandler(
        'SyncedMap.set(), operation: publish ' +
          this.syncChannel +
          ' ' +
          this.keyPrefix +
          ' ' +
          key,
        this.client.publish(this.syncChannel, JSON.stringify(insertMessage)),
      ),
    );
    await Promise.all(operations);
  }

  public async expireTags(
    this: SyncedMap<number>,
    entries: [string, number][],
  ): Promise<void> {
    await this.client.eval(EXPIRE_TAGS, {
      keys: [this.keyPrefix + this.redisKey],
      arguments: [
        this.syncChannel,
        ...entries.flatMap(([tag, timestamp]) => [tag, String(timestamp)]),
      ],
    });
  }

  public async delete(
    keys: string[] | string,
    withoutSyncMessage = false,
  ): Promise<void> {
    debugVerbose(
      'SyncedMap.delete() called with keys',
      this.redisKey,
      keys,
      withoutSyncMessage,
    );

    const keysArray = Array.isArray(keys) ? keys : [keys];
    const operations = [];

    for (const key of keysArray) {
      this.map.delete(key);
    }

    if (!this.customizedSync?.withoutRedisHashmap) {
      operations.push(
        redisErrorHandler(
          'SyncedMap.delete(), operation: hDel ' +
            this.syncChannel +
            ' ' +
            this.keyPrefix +
            ' ' +
            this.redisKey +
            ' ' +
            keysArray,
          this.client.hDel(this.keyPrefix + this.redisKey, keysArray),
        ),
      );
    }

    if (!withoutSyncMessage) {
      const deletionMessage: SyncMessage<V> = {
        type: 'delete',
        keys: keysArray,
      };
      operations.push(
        redisErrorHandler(
          'SyncedMap.delete(), operation: publish ' +
            this.syncChannel +
            ' ' +
            this.keyPrefix +
            ' ' +
            keysArray,
          this.client.publish(
            this.syncChannel,
            JSON.stringify(deletionMessage),
          ),
        ),
      );
    }

    await Promise.all(operations);
    debugVerbose(
      'SyncedMap.delete() finished operations',
      this.redisKey,
      keys,
      operations.length,
    );
  }

  public has(key: string): boolean {
    return this.map.has(key);
  }

  public entries(): IterableIterator<[string, V]> {
    return this.map.entries();
  }
}
