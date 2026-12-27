import { Redis } from 'ioredis';
import { TraceEvent } from './types.js';
import { TomatoDatabase } from './db.js';

export interface TraceQueueAdapter {
  enqueue(event: TraceEvent): Promise<void>;
  enqueueFireAndForget(event: TraceEvent): void;
  close(): Promise<void>;
}

const STREAM_KEY = 'tomato:traces';

export class LocalTraceQueue implements TraceQueueAdapter {
  private readonly db: TomatoDatabase;

  constructor(db: TomatoDatabase) {
    this.db = db;
  }

  public async enqueue(event: TraceEvent): Promise<void> {
    this.db.enqueueTrace(event);
  }

  public enqueueFireAndForget(event: TraceEvent): void {
    // Schedule non-blocking off the synchronous response write path
    setImmediate(() => {
      try {
        this.db.enqueueTrace(event);
      } catch {
        // Never crash or block gateway response on trace enqueue error
      }
    });
  }

  public async close(): Promise<void> {
    // Managed by db owner
  }
}

export class RedisTraceQueue implements TraceQueueAdapter {
  private readonly redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 2,
      enableOfflineQueue: true,
      lazyConnect: true,
    });
    this.redis.connect().catch(() => {
      // Errors surfaced at publish time without crashing gateway startup
    });
  }

  public async enqueue(event: TraceEvent): Promise<void> {
    await this.redis.xadd(STREAM_KEY, 'MAXLEN', '~', '50000', '*', 'payload', JSON.stringify(event));
  }

  public enqueueFireAndForget(event: TraceEvent): void {
    setImmediate(() => {
      this.enqueue(event).catch(() => {
        // Never block hot path if Redis blips
      });
    });
  }

  public async close(): Promise<void> {
    await this.redis.quit().catch(() => undefined);
  }
}

export function createTraceQueue(opts: {
  backend: 'local' | 'redis';
  db: TomatoDatabase;
  redisUrl?: string;
}): TraceQueueAdapter {
  if (opts.backend === 'redis' && opts.redisUrl) {
    return new RedisTraceQueue(opts.redisUrl);
  }
  return new LocalTraceQueue(opts.db);
}
