/**
 * API GATEWAY
 * -----------------------------------------------------------------------
 * The single public-facing entry point for clients. Responsibilities:
 *   - Terminate client requests (REST, this is the ONLY REST-facing layer
 *     that talks to the outside world).
 *   - Enforce authentication (JWT) on protected routes.
 *   - Rate-limit requests to protect downstream services.
 *   - Forward requests to the User Service (the Notification Service is
 *     never called synchronously — it only reacts to NATS events — but the
 *     gateway does expose a read-only route to fetch a user's notification
 *     history for convenience).
 *   - Attach the internal shared-secret header so downstream services can
 *     verify a request actually came through the gateway.
 *
 * This gateway does NOT talk to NATS directly and has no knowledge of the
 * event-driven communication happening between User Service and
 * Notification Service — that is intentionally an internal implementation
 * detail hidden from clients.
 * -----------------------------------------------------------------------
 */

require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 4000;

const JWT_SECRET = process.env.JWT_SECRET;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY;
const USER_SERVICE_URL = process.env.USER_SERVICE_URL || 'http://localhost:4001';
const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://localhost:4002';

if (!JWT_SECRET || !INTERNAL_API_KEY) {
  console.error('FATAL: JWT_SECRET and INTERNAL_API_KEY must be set in environment');
  process.exit(1);
}

app.use(helmet());
app.use(cors());
app.use(express.json());

// Basic protection against brute-force / abuse. Tune per-route in production.
const publicLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 100 });
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20 }); // stricter on login/register
app.use(publicLimiter);

function internalHeaders() {
  return { 'x-internal-api-key': INTERNAL_API_KEY, 'Content-Type': 'application/json' };
}

function forwardError(res, err, fallbackMsg) {
  if (err.response) {
    return res.status(err.response.status).json(err.response.data);
  }
  console.error(fallbackMsg, err.message);
  return res.status(502).json({ error: 'Upstream service unavailable' });
}

/**
 * JWT auth middleware for protected gateway routes.
 */
function requireAuth(req, res, next) {
  const header = req.header('authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ error: 'Missing or malformed Authorization header' });
  }
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'api-gateway' }));

/**
 * POST /api/auth/register  -> proxies to User Service
 */
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const response = await axios.post(`${USER_SERVICE_URL}/users/register`, req.body, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    return res.status(response.status).json(response.data);
  } catch (err) {
    return forwardError(res, err, 'Failed to reach user-service for register:');
  }
});

/**
 * POST /api/auth/login -> proxies to User Service
 */
app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const response = await axios.post(`${USER_SERVICE_URL}/users/login`, req.body, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    return res.status(response.status).json(response.data);
  } catch (err) {
    return forwardError(res, err, 'Failed to reach user-service for login:');
  }
});

/**
 * GET /api/users/me -> protected, proxies to User Service using the
 * user id embedded in the caller's JWT.
 */
app.get('/api/users/me', requireAuth, async (req, res) => {
  try {
    const response = await axios.get(`${USER_SERVICE_URL}/users/${req.user.sub}`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    return res.status(response.status).json(response.data);
  } catch (err) {
    return forwardError(res, err, 'Failed to reach user-service for profile:');
  }
});

/**
 * GET /api/notifications/me -> protected, proxies to Notification Service.
 * This is a plain read-only HTTP query, distinct from the async NATS
 * event flow that populated the notifications in the first place.
 */
app.get('/api/notifications/me', requireAuth, async (req, res) => {
  try {
    const response = await axios.get(`${NOTIFICATION_SERVICE_URL}/notifications/${req.user.sub}`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    return res.status(response.status).json(response.data);
  } catch (err) {
    return forwardError(res, err, 'Failed to reach notification-service:');
  }
});

// Fallback 404 for anything else.
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

app.listen(PORT, () => console.log(`[api-gateway] listening on port ${PORT}`));
