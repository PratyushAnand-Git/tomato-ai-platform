import { Redis } from 'ioredis';
import { TomatoDatabase, loadConfig, type TraceEvent } from '@tomato/shared';

const config = loadConfig();
const db = new TomatoDatabase(config.sqlitePath);

let running = true;
let processedTotal = 0;

async function drainLocalQueue(): Promise<number> {
  const batch = db.dequeueTraces(100);
  if (batch.length === 0) return 0;

  const ackIds: number[] = [];
  for (const msg of batch) {
    try {
      db.insertTrace(msg.event);
      ackIds.push(msg.id);
      processedTotal++;
    } catch (err) {
      db.failQueueTrace(msg.id, (err as Error).message);
    }
  }
  db.ackTraces(ackIds);
  return ackIds.length;
}

async function runLocalLoop(): Promise<void> {
  console.log('[trace-worker] Running with local durable queue backend');
  while (running) {
    try {
      const count = await drainLocalQueue();
      if (count === 0) {
        await new Promise((r) => setTimeout(r, 150));
      }
    } catch (err) {
      console.error('[trace-worker] Loop error:', (err as Error).message);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  // Final flush on shutdown
  await drainLocalQueue();
}

async function runRedisLoop(): Promise<void> {
  const STREAM = 'tomato:traces';
  const GROUP = 'tomato-trace-workers';
  const CONSUMER = `worker-${process.pid}`;
  const redis = new Redis(config.redisUrl);

  try {
    await redis.xgroup('CREATE', STREAM, GROUP, '0', 'MKSTREAM');
  } catch (err) {
    if (!(err as Error).message.includes('BUSYGROUP')) throw err;
  }

  console.log(`[trace-worker] Consuming Redis stream "${STREAM}" as ${CONSUMER}`);
  while (running) {
    try {
      const res = (await redis.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', '50', 'BLOCK', '500', 'STREAMS', STREAM, '>')) as
        | Array<[string, Array<[string, string[]]>]>
        | null;
      if (!res) continue;
      for (const [, entries] of res) {
        for (const [id, fields] of entries) {
          const payloadIdx = fields.indexOf('payload');
          if (payloadIdx !== -1 && fields[payloadIdx + 1]) {
            const event = JSON.parse(fields[payloadIdx + 1]) as TraceEvent;
            db.insertTrace(event);
            processedTotal++;
          }
          await redis.xack(STREAM, GROUP, id);
        }
      }
    } catch (err) {
      console.error('[trace-worker] Redis error:', (err as Error).message);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await redis.quit().catch(() => undefined);
}

process.on('SIGINT', () => {
  running = false;
  console.log(`[trace-worker] Shutting down (processed ${processedTotal} traces)`);
  setTimeout(() => {
    db.close();
    process.exit(0);
  }, 300);
});

(config.queueBackend === 'redis' ? runRedisLoop() : runLocalLoop()).catch((err) => {
  console.error('[trace-worker] Fatal error:', err);
  process.exit(1);
});
