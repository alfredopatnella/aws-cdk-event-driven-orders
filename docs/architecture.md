# Architecture

🌐 Language: **English** | [Español](es/architecture.md)

This document goes deeper than the README. It assumes you've already read
the README's overview and want to understand *why* the system is shaped
this way, not just what it deploys.

## System context

A single client-facing capability — "create an order" — needs to trigger
several unrelated reactions: reserve inventory, notify the customer, and
record an audit trail. Those reactions have nothing to do with each other,
run at different speeds, and may be added to or removed independently over
the life of the system. The architecture question this project answers is:
**how do you let independent reactions happen without wiring the producer
to every one of them?**

The answer used here is **choreography via a domain event**: the Order API
publishes a fact (`OrderCreated`) to an EventBridge custom bus, and each
interested party subscribes to that fact with its own rule. See
[Orchestration vs. choreography](#orchestration-vs-choreography) below.

## Component responsibilities

| Component | Responsibility | Does NOT do |
|---|---|---|
| API Gateway (`OrdersApi`) | Accepts `POST /orders` over HTTPS, invokes the producer | Business logic, validation |
| Order Producer Lambda | Validates the request, computes `orderId`/`total`, publishes `OrderCreated` | Call Inventory, Notification, or the audit queue directly |
| `OrdersEventBus` (custom EventBridge bus) | Receives events, evaluates every rule independently, delivers to matching targets | Guarantee ordering across targets; guarantee all-or-nothing delivery |
| Inventory Lambda | Simulates reserving inventory for the order | Persist real inventory state |
| Notification Lambda | Simulates sending an order confirmation | Send a real email |
| Audit SQS queue | Durably holds a copy of every `OrderCreated` event | Process/interpret the event — no worker currently drains it |
| High-value orders SQS queue | Educational-only. Receives `OrderCreated` events where `detail.total >= 100` | Anything production-relevant — it exists purely to demonstrate content filtering |
| Target DLQs (Inventory, Notification) | Capture events EventBridge could not deliver to that specific target after retries | Capture SQS *consumer* processing failures — there is no consumer for the audit/high-value queues in this sample |
| CloudWatch alarms | Signal when a target DLQ has messages, or the producer is erroring | Page anyone — no action is attached |

## The event contract

Every event this project emits looks like this on the wire:

```json
{
  "version": "0",
  "id": "9f8e7d6c-...",
  "detail-type": "OrderCreated",
  "source": "sample.orders",
  "account": "123456789012",
  "time": "2026-08-17T12:00:00Z",
  "region": "us-east-1",
  "detail": {
    "version": "1.0",
    "orderId": "b0e5...",
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "total": 50,
    "currency": "USD",
    "items": [{ "productId": "product-101", "quantity": 2, "unitPrice": 25 }],
    "createdAt": "2026-08-17T12:00:00Z"
  }
}
```

Two things are versioned here, and they are **not the same concept**:

- The **EventBridge envelope's `version`** field describes the shape of the
  PutEvents envelope itself (currently always `"0"`). It is controlled by
  AWS, not by this project.
- **`detail.version`** is *our* field, describing the version of the
  `OrderCreated` business contract. This project defines and owns it. See
  `src/shared/events.ts` and `schemas/order-created-v1.json`.

Do not confuse the two when reading AWS documentation about EventBridge
"schema versions" — that terminology usually refers to the envelope, while
this project's versioning concern is the `detail` payload.

## Custom event bus vs. the default bus

This stack creates its own `EventBus` (named `<stack-name>-orders`) instead
of publishing to the account's default event bus. Reasons:

- **Application boundary** — rules for this domain don't get mixed in with
  rules other teams/services register on the default bus.
- **Clearer ownership** — anyone auditing this bus's rules knows they all
  belong to the orders domain.
- **Easier IAM scoping** — the producer's `events:PutEvents` grant is scoped
  to this bus's ARN specifically (see the stack's `grantPutEventsTo` call),
  not to every bus in the account.
- **Separation from AWS service events** — the default bus also receives
  events from many AWS services (e.g. EC2 state changes). A dedicated bus
  avoids any risk of rule patterns accidentally matching unrelated traffic.

## Rule evaluation and fan-out

EventBridge is a router, not a queue. When `PutEvents` succeeds, EventBridge
evaluates **every rule on that bus independently** against the event. Any
rule whose `eventPattern` matches gets a **separate delivery** to each of
its targets. This project registers four rules on `OrdersEventBus`:

```mermaid
flowchart LR
    Producer[Order Producer Lambda] -->|PutEvents| Bus[OrdersEventBus]
    Bus -->|order-created-to-inventory| Inventory[Inventory Lambda]
    Bus -->|order-created-to-notification| Notification[Notification Lambda]
    Bus -->|order-created-to-audit| Audit[Audit SQS Queue]
    Bus -->|high-value-order-created &#40;total &gt;= 100&#41;| HighValue[High-Value Orders SQS Queue]

    Inventory -. failed delivery .-> InventoryDLQ[Inventory Target DLQ]
    Notification -. failed delivery .-> NotificationDLQ[Notification Target DLQ]
```

The first three rules use the baseline pattern:

```json
{ "source": ["sample.orders"], "detail-type": ["OrderCreated"] }
```

The fourth rule (`high-value-order-created`) adds a numeric content filter:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"],
  "detail": { "total": [{ "numeric": [">=", 100] }] }
}
```

That filtering happens **inside EventBridge**, evaluated against the raw
event — the producer contains no `if (order.total >= 100)` branch anywhere.
This rule and its queue exist purely to teach content-based filtering; they
are not part of the "core" three-consumer scenario the rest of this doc
describes.

## Request/event lifecycle

```mermaid
sequenceDiagram
    participant Client
    participant API as API Gateway
    participant Producer as Order Producer
    participant Bus as EventBridge
    participant Inventory
    participant Notification
    participant Audit as Audit Queue

    Client->>API: POST /orders
    API->>Producer: Invoke
    Producer->>Bus: PutEvents(OrderCreated)
    Producer-->>Client: 202 Accepted

    Bus->>Inventory: OrderCreated
    Bus->>Notification: OrderCreated
    Bus->>Audit: OrderCreated
```

The three arrows leaving `Bus` are independent deliveries, not a sequence of
calls. EventBridge does not wait for Inventory to finish before delivering
to Notification. The `202 Accepted` response to the client happens as soon
as `PutEvents` is acknowledged — it says "this fact was recorded," not "all
downstream work is complete."

## Failure isolation

```mermaid
sequenceDiagram
    participant Bus as EventBridge
    participant Inventory
    participant Notification
    participant InventoryDLQ as Inventory Target DLQ

    Bus->>Inventory: OrderCreated
    Inventory-->>Bus: Failure (thrown error)

    Bus->>Notification: OrderCreated
    Notification-->>Bus: Success

    Bus->>Inventory: Retry
    Inventory-->>Bus: Failure

    Bus->>InventoryDLQ: Event (retries exhausted)
```

If you submit an order with `"simulateFailure": "inventory"`, the Inventory
Lambda throws on every invocation. EventBridge retries **only the Inventory
target** — Notification and the Audit queue are unaffected, because each
target's delivery is independent. This is the central benefit fan-out
architectures like this buy you: one consumer's bug or outage does not
block or roll back the others.

## Retries and target dead-letter queues

This stack configures the Inventory and Notification Lambda targets with:

- `maximumRetryAttempts`: **2**
- `maximumEventAge`: **1800 seconds (30 minutes)**

These are demo-friendly values, not AWS defaults (AWS defaults to 185
retries over 24 hours). Be precise about what's actually happening:

1. EventBridge invokes the target.
2. If the target invocation fails (the Lambda throws, or returns an error
   for a synchronous integration), EventBridge retries according to the
   rule target's retry policy — up to 2 more attempts here, and only while
   the event is younger than 30 minutes.
3. Once retries are exhausted (or the event ages out), and a
   `deadLetterQueue` is configured on that target, EventBridge sends the
   event to that target's DLQ.

**This is an EventBridge target DLQ, not an SQS consumer DLQ.** There is no
SQS visibility timeout, no redrive policy, and no polling consumer involved
in this mechanism at all — it's EventBridge-to-target delivery retries,
independent of any queue. Compare to the classic SQS worker pattern:

```text
EventBridge target DLQ (this project):
  EventBridge --(delivery attempt)--> Lambda target --(fails, retries exhausted)--> Target DLQ

SQS worker DLQ (NOT what's shown above):
  Producer --> SQS queue --(consumer polls, fails, visibility timeout expires, repeats)--> Redrive policy --> DLQ
```

Only the Inventory and Notification targets have a DLQ configured in this
stack. The Audit and high-value-orders SQS targets do not — SQS accepting a
message from EventBridge essentially always succeeds barring a permissions
or throttling problem, so a DLQ there teaches less. A real system could add
one the same way.

## Event versioning and schema evolution

`detail.version` is currently `"1.0"` for every event this project emits.
Versioning principles this project follows (and recommends):

- **Prefer additive changes.** Adding a new optional field (e.g.
  `salesChannel`) does not require a version bump — existing consumers that
  don't read the field are unaffected.
- **Consumers should tolerate fields they don't use.** Don't fail parsing
  on unknown fields.
- **Don't silently repurpose a field's meaning.** If `total` needs to
  become tax-inclusive vs. exclusive, that's a breaking change even though
  the field's type didn't change.
- **Breaking changes may justify a new version** (`"2.0"`), potentially
  published as a new `detail-type` (e.g. `OrderCreatedV2`) so old and new
  consumers can coexist during a migration.
- **Producers and consumers should agree on a stable contract.** The
  `schemas/order-created-v1.json` file in this repo is that agreement,
  written down.

Example additive evolution:

```jsonc
// v1.0, as shipped
{ "version": "1.0", "orderId": "...", "total": 75 }

// still v1.0 — additive, non-breaking
{ "version": "1.0", "orderId": "...", "total": 75, "salesChannel": "web" }

// v2.0 — a genuinely breaking change would warrant this
{ "version": "2.0", "orderId": "...", /* different shape */ }
```

This project does **not** implement any migration framework, transformer,
or dual-write mechanism — that would be over-engineering for a teaching
sample. The point is the principle, not the tooling.

## Event schemas and the Schema Registry

`schemas/order-created-v1.json` is a hand-written JSON Schema
(draft 2020-12) describing the `OrderCreated` detail payload. It exists to:

- document the contract in a machine-readable form,
- give producer/consumer teams something concrete to agree on,
- make future code-generation or validation tooling straightforward to add.

**This project does not provision an AWS EventBridge Schema Registry or a
discovered/registered schema resource.** In a production system, EventBridge's
built-in Schema Registry can *discover* schemas from live traffic on a bus,
or you can register schemas explicitly, then generate strongly-typed
bindings for producers and consumers and browse schemas in the console. That
would be a reasonable next step for this project, but it was deliberately
left out here to avoid adding infrastructure that doesn't materially
improve a first read of the architecture. If you enable schema discovery on
`OrdersEventBus` yourself, you'll see it pick up the `OrderCreated` shape
automatically.

## Event ownership: events vs. commands

`OrderCreated` is a **domain event**, owned by the order-producing side of
the system. It should be modeled around what actually happened, not around
any one consumer's internal needs.

- **Event** (`OrderCreated`): "This happened." Past tense, a statement of
  fact, no expectation of a specific response.
- **Command** (e.g. a hypothetical `SendOrderConfirmationEmail`): "Please do
  this." Addressed to a specific handler, with an expected action.

This project only publishes events. Notification and Inventory each decide
*for themselves* whether and how to react to `OrderCreated` — the producer
never issues them a command.

## Orchestration vs. choreography

- **Orchestration**: a coordinator explicitly calls each participant and
  controls the sequence (`Coordinator -> Inventory -> Payment ->
  Notification`). Step Functions is the natural AWS tool for this.
- **Choreography** (what this project demonstrates): there is no
  coordinator. Each consumer reacts independently to `OrderCreated`; the
  producer has no idea who's listening.

Choreography's benefit is exactly the loose coupling this project is built
to teach: new consumers can subscribe without anyone touching the producer.
Its cost is that there's no single place to see "the whole workflow" — you
have to look at all the rules to reconstruct what happens after an order is
created. For a handful of independent reactions like this, that tradeoff
favors choreography; for a process with many ordered steps and compensating
actions, orchestration is usually easier to reason about.

## Architecture alternatives considered

See the README's "EventBridge vs. direct Lambda invocation" and
"EventBridge vs. SQS" sections for a detailed comparison. In short:

- **Direct Lambda invocation** is simpler when a producer intentionally
  calls one specific, known operation and tight coupling is acceptable.
- **SQS** is the right tool when the central concern is *who processes this
  work* — durable buffering, backpressure, one worker pool.
- **SNS** fits simple pub/sub fan-out, especially notification-style
  patterns, without EventBridge's richer content-based filtering.
- **EventBridge** fits when many independent parties need to react to a
  domain fact and routing should be declarative.
- **Step Functions** fits when you want orchestration instead of
  choreography.
- **EventBridge Pipes** is worth knowing about for point-to-point
  integrations (e.g. DynamoDB Streams -> filter -> enrich -> target)
  where it can replace custom glue Lambdas — not used in this sample.

None of these are implemented side-by-side here; the sample commits to one
architecture (EventBridge choreography) so it stays easy to follow.

## What would need to change for production

See the README's "What would change for production?" section — this
document intentionally stops at explaining the sample as built.
