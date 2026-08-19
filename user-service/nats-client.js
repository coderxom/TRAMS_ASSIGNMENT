/**
 * NATS client wrapper.
 *
 * Reliability notes:
 *  - Uses JetStream (NATS's persistence layer) instead of plain core NATS
 *    pub/sub. Core NATS is fire-and-forget: if the Notification Service is
 *    down when an event is published, the message is lost forever.
 *    JetStream persists messages to a stream so subscribers can catch up
 *    after a restart — this is what makes the communication "reliable"
 *    rather than best-effort.
 *  - TLS + username/password (or NKey/JWT) auth should be configured on the
 *    NATS server itself for production; connection options below read
 *    credentials from environment variables so no secrets are hardcoded.
 */

const { connect, StringCodec, credsAuthenticator } = require('nats');

const sc = StringCodec();
let nc; // shared connection
let js; // JetStream context

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const NATS_USER = process.env.NATS_USER;
const NATS_PASS = process.env.NATS_PASSWORD;
const STREAM_NAME = 'USER_EVENTS';

async function connectNats() {
  const opts = { servers: NATS_URL, reconnectTimeWait: 1000, maxReconnectAttempts: -1 };
  if (NATS_USER && NATS_PASS) {
    opts.user = NATS_USER;
    opts.pass = NATS_PASS;
  }

  nc = await connect(opts);
  console.log(`[user-service] connected to NATS at ${NATS_URL}`);

  js = nc.jetstream();
  const jsm = await nc.jetstreamManager();

  // Idempotently ensure the stream exists. Subjects use a hierarchical
  // naming convention (user.*) so the stream captures all user-domain events.
  try {
    await jsm.streams.info(STREAM_NAME);
  } catch {
    await jsm.streams.add({
      name: STREAM_NAME,
      subjects: ['user.*'],
      retention: 'limits',
      max_age: 24 * 60 * 60 * 1_000_000_000, // 24h in nanoseconds
      storage: 'file',
    });
    console.log(`[user-service] created JetStream stream "${STREAM_NAME}"`);
  }

  (async () => {
    for await (const status of nc.status()) {
      console.log(`[user-service] NATS status: ${status.type}`);
    }
  })().catch(() => {});

  return nc;
}

/**
 * Publish an event with at-least-once delivery guarantees via JetStream.
 * Retries a couple of times on transient failure before giving up (the
 * caller logs the failure so it can be alerted on / retried out-of-band).
 */
async function publishEvent(subject, payload, attempt = 1) {
  if (!js) throw new Error('NATS JetStream not initialized');
  const data = sc.encode(JSON.stringify({ ...payload, _publishedAt: new Date().toISOString() }));

  try {
    const ack = await js.publish(subject, data, { msgID: `${subject}-${payload.userId}-${Date.now()}` });
    return ack;
  } catch (err) {
    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, 300 * attempt));
      return publishEvent(subject, payload, attempt + 1);
    }
    throw err;
  }
}

async function closeNats() {
  if (nc) await nc.drain();
}

module.exports = { connectNats, publishEvent, closeNats };
