/**
 * NATS subscriber wrapper.
 *
 * Reliability notes:
 *  - Uses a JetStream DURABLE consumer. If this service crashes or is
 *    redeployed, it resumes exactly where it left off instead of missing
 *    events that were published while it was down (unlike a plain core
 *    NATS subscription, which only sees messages published while it is
 *    actively connected).
 *  - Messages are only ack()'d after the handler completes successfully.
 *    If the handler throws, the message is nak()'d and JetStream will
 *    redeliver it, giving at-least-once processing semantics.
 */

const { connect, StringCodec, AckPolicy, DeliverPolicy } = require('nats');

const sc = StringCodec();
let nc;

const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222';
const NATS_USER = process.env.NATS_USER;
const NATS_PASS = process.env.NATS_PASSWORD;
const STREAM_NAME = 'USER_EVENTS';
const CONSUMER_NAME = 'notification-service-consumer';

async function connectNats() {
  const opts = { servers: NATS_URL, reconnectTimeWait: 1000, maxReconnectAttempts: -1 };
  if (NATS_USER && NATS_PASS) {
    opts.user = NATS_USER;
    opts.pass = NATS_PASS;
  }

  nc = await connect(opts);
  console.log(`[notification-service] connected to NATS at ${NATS_URL}`);

  (async () => {
    for await (const status of nc.status()) {
      console.log(`[notification-service] NATS status: ${status.type}`);
    }
  })().catch(() => {});

  return nc;
}

/**
 * handlers: { [subject: string]: (payload: object) => void }
 */
async function subscribeToUserEvents(handlers) {
  const jsm = await nc.jetstreamManager();
  const js = nc.jetstream();

  // Ensure the stream exists (idempotent — User Service also creates it,
  // whichever service starts first wins, the other just confirms it).
  try {
    await jsm.streams.info(STREAM_NAME);
  } catch {
    await jsm.streams.add({ name: STREAM_NAME, subjects: ['user.*'], storage: 'file' });
  }

  // Create (or reuse) a durable consumer so redelivery/resume works across restarts.
  try {
    await jsm.consumers.info(STREAM_NAME, CONSUMER_NAME);
  } catch {
    await jsm.consumers.add(STREAM_NAME, {
      durable_name: CONSUMER_NAME,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      max_deliver: 5, // retry a poison message up to 5 times, then it's parked
    });
  }

  const consumer = await js.consumers.get(STREAM_NAME, CONSUMER_NAME);
  const sub = await consumer.consume();

  (async () => {
    for await (const msg of sub) {
      try {
        const payload = JSON.parse(sc.decode(msg.data));
        const handler = handlers[msg.subject];
        if (handler) {
          await handler(payload);
        } else {
          console.warn(`[notification-service] no handler for subject ${msg.subject}`);
        }
        msg.ack();
      } catch (err) {
        console.error(`[notification-service] error handling message on ${msg.subject}:`, err.message);
        msg.nak(); // ask JetStream to redeliver
      }
    }
  })().catch((err) => console.error('[notification-service] consume loop crashed:', err));

  console.log(`[notification-service] subscribed to subjects: ${Object.keys(handlers).join(', ')}`);
}

async function closeNats() {
  if (nc) await nc.drain();
}

module.exports = { connectNats, subscribeToUserEvents, closeNats };
