/**
 * NOTIFICATION SERVICE
 * -----------------------------------------------------------------------
 * Responsibilities:
 *   - Subscribe to user-domain events published on NATS (JetStream) by the
 *     User Service, and "send" notifications in response (e.g. welcome
 *     email on registration, login alert on login).
 *   - Expose a minimal HTTP surface ONLY for health checks and for the
 *     API Gateway to query a user's notification history — it does NOT
 *     receive events over HTTP; events only arrive via NATS.
 *
 * This service has zero knowledge of the User Service's network address.
 * It only knows about NATS subjects, which is what decouples the two
 * services and satisfies the "no REST/WebSockets between services"
 * requirement.
 * -----------------------------------------------------------------------
 */

require('dotenv').config();
const express = require('express');
const { connectNats, subscribeToUserEvents, closeNats } = require('./nats-subscriber');

const app = express();
const PORT = process.env.PORT || 4002;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;

if (!INTERNAL_API_KEY) {
  console.error('FATAL: INTERNAL_API_KEY must be set in environment');
  process.exit(1);
}

// In-memory notification log, keyed by userId. In production this would be
// a real database (and "sending" would call an email/SMS provider).
const notificationsByUser = new Map();

function recordNotification(userId, notification) {
  const list = notificationsByUser.get(userId) || [];
  list.push(notification);
  notificationsByUser.set(userId, list);
}

function requireInternalAuth(req, res, next) {
  const key = req.header('x-internal-api-key');
  if (!key || key !== INTERNAL_API_KEY) {
    return res.status(403).json({ error: 'Forbidden: direct external access is not allowed' });
  }
  next();
}

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'notification-service' }));

app.use(requireInternalAuth);

app.get('/notifications/:userId', express.json(), (req, res) => {
  const list = notificationsByUser.get(req.params.userId) || [];
  res.json({ userId: req.params.userId, notifications: list });
});

/**
 * Event handlers — this is the "business logic" triggered by messages
 * arriving from NATS, completely decoupled from the HTTP layer above.
 */
function handleUserRegistered(event) {
  const notification = {
    type: 'WELCOME_EMAIL',
    channel: 'email',
    to: event.email,
    subject: `Welcome, ${event.name}!`,
    body: `Hi ${event.name}, thanks for signing up.`,
    sentAt: new Date().toISOString(),
  };
  // Simulated send — swap with a real provider (SES, SendGrid, etc.) later.
  console.log(`[notification-service] Sending welcome email to ${event.email}`);
  recordNotification(event.userId, notification);
}

function handleUserLogin(event) {
  const notification = {
    type: 'LOGIN_ALERT',
    channel: 'email',
    to: event.email,
    subject: 'New login to your account',
    body: `We noticed a new login at ${event.loginAt}.`,
    sentAt: new Date().toISOString(),
  };
  console.log(`[notification-service] Sending login alert to ${event.email}`);
  recordNotification(event.userId, notification);
}

async function start() {
  await connectNats();
  await subscribeToUserEvents({
    'user.registered': handleUserRegistered,
    'user.login': handleUserLogin,
  });
  app.listen(PORT, () => console.log(`[notification-service] listening on port ${PORT}`));
}

process.on('SIGINT', async () => {
  await closeNats();
  process.exit(0);
});

start().catch((err) => {
  console.error('[notification-service] failed to start:', err);
  process.exit(1);
});
