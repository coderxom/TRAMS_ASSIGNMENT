/**
 * USER SERVICE
 * -----------------------------------------------------------------------
 * Responsibilities:
 *   - Expose REST endpoints for user registration & login (client-facing,
 *     accessed only through the API Gateway).
 *   - Publish domain events (user.registered, user.login) to NATS so the
 *     Notification Service can react to them asynchronously.
 *
 * NOTE ON THE "NO REST/WEBSOCKETS BETWEEN SERVICES" REQUIREMENT:
 *   This service NEVER calls the Notification Service directly. All
 *   inter-service communication happens by publishing messages onto NATS
 *   subjects. The Notification Service independently subscribes to those
 *   subjects. Neither service is aware of the other's network address.
 * -----------------------------------------------------------------------
 */

require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { connectNats, publishEvent, closeNats } = require('./nats-client');
const { validateRegisterInput, validateLoginInput } = require('./validators');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 4001;
const JWT_SECRET = process.env.JWT_SECRET;
const INTERNAL_API_KEY = process.env.INTERNAL_API_KEY; // shared secret w/ gateway

if (!JWT_SECRET || !INTERNAL_API_KEY) {
  console.error('FATAL: JWT_SECRET and INTERNAL_API_KEY must be set in environment');
  process.exit(1);
}

// In-memory "database" — swap for Postgres/Mongo in production.
// Kept simple deliberately so the assignment stays focused on the
// messaging/architecture requirements rather than DB setup.
const users = new Map(); // email -> { id, name, email, passwordHash, createdAt }

/**
 * Middleware: only requests coming from the API Gateway (carrying the
 * shared internal key) are allowed to hit this service directly.
 * This service is never meant to be exposed to the public internet.
 */
function requireInternalAuth(req, res, next) {
  const key = req.header('x-internal-api-key');
  if (!key || key !== INTERNAL_API_KEY) {
    return res.status(403).json({ error: 'Forbidden: direct external access is not allowed' });
  }
  next();
}

app.use(requireInternalAuth);

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'user-service' }));

/**
 * POST /users/register
 */
app.post('/users/register', async (req, res) => {
  try {
    const { valid, errors } = validateRegisterInput(req.body);
    if (!valid) return res.status(400).json({ errors });

    const { name, email, password } = req.body;
    const normalizedEmail = email.trim().toLowerCase();

    if (users.has(normalizedEmail)) {
      return res.status(409).json({ error: 'A user with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const user = {
      id: uuidv4(),
      name: name.trim(),
      email: normalizedEmail,
      passwordHash,
      createdAt: new Date().toISOString(),
    };
    users.set(normalizedEmail, user);

    // Publish event asynchronously — do not block the HTTP response on it,
    // but do log failures so they aren't silently swallowed.
    publishEvent('user.registered', {
      userId: user.id,
      name: user.name,
      email: user.email,
      registeredAt: user.createdAt,
    }).catch((err) => console.error('[user-service] Failed to publish user.registered:', err.message));

    const { passwordHash: _omit, ...safeUser } = user;
    return res.status(201).json({ user: safeUser });
  } catch (err) {
    console.error('[user-service] register error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

/**
 * POST /users/login
 */
app.post('/users/login', async (req, res) => {
  try {
    const { valid, errors } = validateLoginInput(req.body);
    if (!valid) return res.status(400).json({ errors });

    const { email, password } = req.body;
    const normalizedEmail = email.trim().toLowerCase();
    const user = users.get(normalizedEmail);

    // Constant-ish response to avoid leaking whether an email is registered.
    const invalidMsg = { error: 'Invalid email or password' };
    if (!user) return res.status(401).json(invalidMsg);

    const match = await bcrypt.compare(password, user.passwordHash);
    if (!match) return res.status(401).json(invalidMsg);

    const token = jwt.sign(
      { sub: user.id, email: user.email, name: user.name },
      JWT_SECRET,
      { expiresIn: '2h' }
    );

    publishEvent('user.login', {
      userId: user.id,
      email: user.email,
      loginAt: new Date().toISOString(),
    }).catch((err) => console.error('[user-service] Failed to publish user.login:', err.message));

    return res.json({ token, expiresIn: '2h' });
  } catch (err) {
    console.error('[user-service] login error:', err);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/users/:id', (req, res) => {
  const user = [...users.values()].find((u) => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  const { passwordHash: _omit, ...safeUser } = user;
  return res.json({ user: safeUser });
});

async function start() {
  await connectNats();
  app.listen(PORT, () => console.log(`[user-service] listening on port ${PORT}`));
}

process.on('SIGINT', async () => {
  await closeNats();
  process.exit(0);
});

start().catch((err) => {
  console.error('[user-service] failed to start:', err);
  process.exit(1);
});
