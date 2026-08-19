# Architecture

## Overview Diagram

```mermaid
flowchart TB
    Client(["Client App / Browser"])

    subgraph Gateway["API Gateway (Port 4000)"]
        GW["Express Server<br/>JWT verification<br/>Rate limiting<br/>Request forwarding"]
    end

    subgraph US["User Service (Port 4001)"]
        USAPI["REST endpoints:<br/>/users/register<br/>/users/login<br/>/users/:id"]
        USPub["NATS Publisher<br/>(JetStream)"]
    end

    subgraph NS["Notification Service (Port 4002)"]
        NSSub["NATS Subscriber<br/>(Durable JetStream Consumer)"]
        NSAPI["REST endpoint:<br/>/notifications/:userId"]
    end

    subgraph Broker["NATS + JetStream (Port 4222)"]
        Stream[["Stream: USER_EVENTS<br/>Subjects: user.registered, user.login"]]
    end

    Client -- "HTTPS REST" --> GW
    GW -- "Internal REST + shared secret" --> USAPI
    GW -- "Internal REST + shared secret" --> NSAPI

    USAPI --> USPub
    USPub -- "Publish event (async, persisted)" --> Stream
    Stream -- "Durable subscription (redeliver on crash)" --> NSSub
    NSSub -- "handles event, writes notification" --> NSAPI

    style Broker fill:#1f2937,stroke:#374151,color:#fff
    style Gateway fill:#1e3a8a,stroke:#1e40af,color:#fff
    style US fill:#065f46,stroke:#047857,color:#fff
    style NS fill:#7c2d12,stroke:#9a3412,color:#fff
```

## Key Design Decisions

### 1. Client-facing traffic vs. inter-service traffic are kept separate
The **API Gateway** is the only component clients ever talk to. It talks to
User Service and Notification Service over plain internal REST calls
(protected by a shared secret header, `x-internal-api-key`), since the
assignment's "no REST/WebSockets" rule applies specifically to
**User Service ↔ Notification Service** communication, not to
gateway-to-service traffic.

### 2. User Service and Notification Service never call each other directly
They don't know each other's URL, port, or even that the other exists.
All communication is mediated entirely through **NATS JetStream**:

- User Service **publishes** `user.registered` and `user.login` events to
  the `USER_EVENTS` stream.
- Notification Service **subscribes** to that stream via a durable
  consumer and reacts independently.

This is a textbook **event-driven / pub-sub architecture** — services are
decoupled in time (subscriber can be offline when the event is published)
and in space (neither needs the other's network location).

### 3. Why JetStream instead of core NATS pub/sub
Core NATS pub/sub is fire-and-forget — if the Notification Service is down
when an event fires, that event is lost. JetStream adds a persistence
layer: events are written to a stream on disk, and a **durable consumer**
tracks exactly which messages the Notification Service has processed. If
the service restarts, it resumes from where it left off instead of
missing anything. Messages are only permanently acknowledged after the
handler completes successfully; on failure they are `nak()`'d and
automatically redelivered (up to 5 attempts), giving **at-least-once
delivery**.

### 4. Security
- **JWT** issued by User Service (verified at the Gateway) authenticates
  end users.
- **Shared internal API key** authenticates gateway→service calls so
  User Service / Notification Service reject any request that didn't come
  through the gateway.
- **bcrypt** (cost factor 12) hashes passwords — plaintext passwords are
  never stored or logged.
- **helmet** + **rate limiting** on the gateway harden the public entry
  point against common attacks and abuse.
- All secrets (JWT secret, internal API key, NATS credentials) are read
  from environment variables — nothing sensitive is hardcoded.

### 5. Scalability
Because User Service and Notification Service communicate only via NATS,
either can be scaled horizontally (multiple replicas) without any code
change — JetStream distributes messages across consumers in the same
durable consumer group. The API Gateway is stateless (JWTs carry all
session info), so it also scales horizontally behind a load balancer.
