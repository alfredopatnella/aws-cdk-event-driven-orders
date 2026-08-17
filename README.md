# AWS CDK Event-Driven Orders

🌐 Language: **English** | [Español](README.es.md)

**API Gateway → EventBridge → Multiple Independent Consumers**

This educational project is documented in both English and Spanish.

This project demonstrates how one domain event can trigger multiple
independent reactions **without the producer knowing who those consumers
are**. It's a complete, deployable AWS CDK (TypeScript) sample built to
teach event-driven architecture — not a framework, not a starter kit.

A [static explainer site](website/index.html) walks through the same
material visually; this README is the detailed reference. Deeper docs live
in [`docs/`](docs/).

---

## Table of contents

- [The problem: tightly coupled producers](#the-problem-tightly-coupled-producers)
- [Architecture](#architecture)
- [Business scenario](#business-scenario)
- [Anatomy of an EventBridge event](#anatomy-of-an-eventbridge-event)
- [Request / event lifecycle](#request--event-lifecycle)
- [Custom EventBridge event bus](#custom-eventbridge-event-bus)
- [EventBridge rules and event filtering](#eventbridge-rules-and-event-filtering)
- [Fan-out: how one event reaches several consumers](#fan-out-how-one-event-reaches-several-consumers)
- [Adding a new consumer](#adding-a-new-consumer)
- [Simulated failures](#simulated-failures)
- [Retries and target dead-letter queues](#retries-and-target-dead-letter-queues)
- [Failure isolation](#failure-isolation)
- [Consumer failure vs. target delivery failure](#consumer-failure-vs-target-delivery-failure)
- [Event schemas](#event-schemas)
- [Event versioning](#event-versioning)
- [Event ownership: events vs. commands](#event-ownership-events-vs-commands)
- [EventBridge vs. direct Lambda invocation](#eventbridge-vs-direct-lambda-invocation)
- [EventBridge vs. SQS](#eventbridge-vs-sqs)
- [Comparison table](#comparison-table)
- [EventBridge target types](#eventbridge-target-types)
- [Resources created](#resources-created)
- [Repository structure](#repository-structure)
- [Testing the system](#testing-the-system)
- [Deployment](#deployment)
- [Destruction](#destruction)
- [What would change for production?](#what-would-change-for-production)
- [Architectural alternatives](#architectural-alternatives)
- [Further reading](#further-reading)

---

## The problem: tightly coupled producers

A natural first design for "creating an order should reserve inventory,
notify the customer, and record an audit trail" is to just call all three
directly from the Order API:

```text
Order API
   |
   +--> Inventory Lambda
   |
   +--> Notification Lambda
   |
   +--> Audit service
```

This works — until it doesn't scale as an organization:

- The producer must know about **every** consumer.
- Adding a new consumer means changing (and redeploying) the producer.
- Failures become harder to isolate — did the *order* fail, or did
  *notification* fail?
- The producer accumulates IAM permissions and runtime dependencies for
  services it doesn't actually own.
- Deployment coupling increases: touching Inventory's logic can mean
  redeploying the Order API.

This project instead does:

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
```

The producer emits **`OrderCreated`** — a fact — and independent consumers
decide for themselves whether they care. Adding, removing, or changing a
consumer never touches the producer.

---

## Architecture

```mermaid
flowchart LR
    Client --> API[API Gateway]
    API --> Producer[Order Producer Lambda]
    Producer -->|PutEvents| Bus[EventBridge Custom Event Bus]

    Bus -->|OrderCreated| Inventory[Inventory Lambda]
    Bus -->|OrderCreated| Notification[Notification Lambda]
    Bus -->|OrderCreated| Audit[Audit SQS Queue]
    Bus -->|"OrderCreated (total >= 100)"| HighValue[High-Value Orders SQS Queue]

    Inventory -. failed delivery .-> InventoryDLQ[Inventory Target DLQ]
    Notification -. failed delivery .-> NotificationDLQ[Notification Target DLQ]
```

The `HighValueOrdersQueue` / `high-value-order-created` rule is a small,
clearly-labeled **educational addition** on top of the core three-consumer
scenario (Inventory / Notification / Audit) — it exists purely to
demonstrate EventBridge content-based filtering without adding a fourth
Lambda. See [Event filtering](#eventbridge-rules-and-event-filtering).

The Order Producer Lambda's code never imports or references Inventory,
Notification, the Audit queue, or the high-value queue. Check
`src/producer/handler.ts` — it only knows about the EventBridge client and
the shared event contract in `src/shared/events.ts`.

---

## Business scenario

A deliberately simple fake commerce example. A client creates an order:

```json
{
  "customerId": "customer-123",
  "customerEmail": "demo@example.com",
  "items": [
    { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
  ]
}
```

The Order API validates the request, assigns an `orderId`, computes
`total`, and publishes `OrderCreated`. Nothing downstream is real:

- Inventory reservation is **simulated** (logged, not persisted).
- Notification sending is **simulated** (logged, not sent).
- There is no order database, no payment processing, and no authentication.

The point is to teach the event-driven wiring, not to build commerce
software.

---

## Anatomy of an EventBridge event

```json
{
  "version": "0",
  "id": "9f8e7d6c-1234-4a5b-9c0d-abcdef012345",
  "detail-type": "OrderCreated",
  "source": "sample.orders",
  "account": "123456789012",
  "time": "2026-08-17T12:00:00Z",
  "region": "us-east-1",
  "resources": [],
  "detail": {
    "version": "1.0",
    "orderId": "b0e5b1d2-3f4a-4c5d-9e0f-1a2b3c4d5e6f",
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "total": 50,
    "currency": "USD",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ],
    "createdAt": "2026-08-17T12:00:00Z"
  }
}
```

| Field | What it is |
|---|---|
| `version` (top level) | **EventBridge envelope version.** Set by AWS, currently always `"0"`. |
| `id` | Unique ID EventBridge assigns to this delivery. |
| `detail-type` | Our event's name: `OrderCreated`. |
| `source` | Our event's namespace: `sample.orders`. |
| `time`, `region`, `account` | Standard envelope metadata. |
| `detail` | **Our business event payload** — the actual `OrderCreatedV1` object. |
| `detail.version` | **Our business contract version.** A different concept from the envelope's `version` above — see [Event versioning](#event-versioning). |

Be careful not to conflate "EventBridge envelope version" with "our domain
event schema version" — they're unrelated numbers that happen to share a
field name at different nesting levels.

---

## Request / event lifecycle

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

Step by step:

1. Client calls `POST /orders`.
2. API Gateway invokes the Order Producer Lambda.
3. Producer validates the request.
4. Producer generates an `orderId` and computes `total`.
5. Producer constructs an `OrderCreatedV1` detail object.
6. Producer calls EventBridge `PutEvents` against the custom bus.
7. EventBridge receives the event on `OrdersEventBus`.
8. EventBridge evaluates **all four rules independently**.
9. Matching rules send the event to their own targets.
10. Inventory Lambda reacts.
11. Notification Lambda reacts — independently, not because Inventory did.
12. The Audit rule sends a copy straight to SQS, no Lambda involved.
13. A failure in one target does not undo delivery to any other target.

The API's `202 Accepted` means **"this fact was recorded,"** not "all
downstream consumers finished." See [Simulated failures](#simulated-failures)
for how to observe this directly.

---

## Custom EventBridge event bus

This stack provisions its own `EventBus` — named `<stack-name>-orders`,
e.g. `AwsCdkEventDrivenOrdersStack-orders` — rather than publishing to the
account's **default** event bus. Reasons:

- **Application boundary** — this domain's rules live on this domain's bus, not mixed with everyone else's.
- **Clearer ownership** — every rule on this bus belongs to the orders system.
- **Easier IAM scoping** — the producer is granted `events:PutEvents` on this bus's ARN specifically, not the whole account.
- **Separation from AWS service events** — the default bus also carries native AWS service state-change events; a dedicated bus avoids any pattern accidentally matching unrelated traffic.

---

## EventBridge rules and event filtering

Four rules exist on `OrdersEventBus`, each evaluated independently by
EventBridge:

| Rule name | Event pattern | Target |
|---|---|---|
| `<stack-name>-order-created-to-inventory` | `{"source": ["sample.orders"], "detail-type": ["OrderCreated"]}` | Inventory Lambda |
| `<stack-name>-order-created-to-notification` | same pattern | Notification Lambda |
| `<stack-name>-order-created-to-audit` | same pattern | Audit SQS queue |
| `<stack-name>-high-value-order-created` | pattern above **plus** `"detail": {"total": [{"numeric": [">=", 100]}]}` | High-value orders SQS queue *(educational only)* |

The baseline pattern:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"]
}
```

The content-based filtering example — high-value orders:

```json
{
  "source": ["sample.orders"],
  "detail-type": ["OrderCreated"],
  "detail": {
    "total": [
      { "numeric": [">=", 100] }
    ]
  }
}
```

EventBridge evaluates this filter **without any application code**. The
producer contains no `if (order.total >= 100) { ... }` branch anywhere —
open `src/producer/handler.ts` and confirm it. The routing decision belongs
entirely to the rule.

> The high-value rule and its queue are a deliberately small addition on
> top of the "core" three-consumer scenario, added specifically to teach
> content-based filtering. It's not meant to represent a real production
> workflow — see `lib/aws-cdk-event-driven-orders-stack.ts` for the comment
> explaining this.

---

## Fan-out: how one event reaches several consumers

```text
                   OrderCreated
                        |
              +---------+---------+
              |         |         |
              v         v         v
          Inventory  Notify     Audit
```

Each target receives its **own, independent delivery**. One target
succeeding or failing has no bearing on the others — there's no shared
transaction, no ordering guarantee across targets, and no rollback.

---

## Adding a new consumer

Today:

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
```

A new requirement (say, an analytics consumer) shows up:

```text
Order API
    |
    v
EventBridge
    |
    +--> Inventory
    +--> Notification
    +--> Audit
    +--> Analytics
```

You add a new EventBridge rule + target. **The producer does not change.**
This is loose coupling in practice: the cost of adding a consumer is
"write a rule," not "coordinate a producer deployment."

---

## Simulated failures

To make retry and failure-isolation behavior observable, the request body
may optionally include:

```json
{ "simulateFailure": "inventory" }
```

or:

```json
{ "simulateFailure": "notification" }
```

The producer copies this field straight into the `OrderCreatedV1` detail
(see `OrderCreatedV1.simulateFailure` in `src/shared/events.ts`), and the
named consumer intentionally throws:

```text
Simulated inventory processing failure
```

> **This is a demo-only mechanism, not a production pattern.** Encoding
> "please misbehave" instructions inside a domain event is not something to
> carry into a real system — a real event should describe only a fact that
> already happened. See `docs/security.md`.

---

## Retries and target dead-letter queues

```text
Event
  |
  v
Target invocation
  |
  X failure
  |
  v
EventBridge retry
  |
  X failure
  |
  v
Retry exhausted
  |
  v
Target DLQ
```

The Inventory and Notification Lambda targets are configured with:

- `maximumRetryAttempts`: **2**
- `maximumEventAge`: **1800 seconds (30 minutes)**

These are demo-friendly values chosen so you can observe a failure land in
a DLQ within minutes — they are **not** the AWS defaults (185 retries over
24 hours).

Precisely what happens: EventBridge attempts delivery to a target. If that
invocation fails, EventBridge retries **that target only**, according to
its retry policy. Once retries are exhausted (or the event ages past 30
minutes), and a `deadLetterQueue` is configured for that target, EventBridge
sends the event there. EventBridge does **not** retry forever, and it does
not affect any other target's delivery.

**This is an EventBridge target DLQ, not an SQS worker/consumer DLQ.**

```text
EventBridge target DLQ (what this project does):
  EventBridge --(delivery attempt)--> Lambda target --(exhausted)--> Target DLQ

SQS consumer/worker DLQ (a different, unrelated pattern):
  Producer --> SQS queue --(consumer polls, fails, visibility timeout expires, repeats)--> Redrive policy --> DLQ
```

Only `InventoryTargetDlq` and `NotificationTargetDlq` exist in this stack.
The Audit and high-value-orders SQS targets have **no** DLQ configured —
SQS accepting a delivery from EventBridge essentially always succeeds
barring a permissions/throttling problem, so a DLQ there teaches less.

---

## Failure isolation

```mermaid
sequenceDiagram
    participant Bus as EventBridge
    participant Inventory
    participant Notification
    participant InventoryDLQ as Inventory Target DLQ

    Bus->>Inventory: OrderCreated
    Inventory-->>Bus: Failure

    Bus->>Notification: OrderCreated
    Notification-->>Bus: Success

    Bus->>Inventory: Retry
    Inventory-->>Bus: Failure

    Bus->>InventoryDLQ: Failed event
```

```text
             OrderCreated
                  |
        +---------+---------+
        |         |         |
        v         v         v
   Inventory   Notify     Audit
      FAIL       OK         OK
        |
      Retry (x2)
        |
     Exhausted
        |
        v
  Inventory Target DLQ
```

Notification and Audit remain successful throughout. **EventBridge does not
roll back successful deliveries** because a sibling target failed — this is
one of the central benefits of the architecture.

---

## Consumer failure vs. target delivery failure

These are related but distinct concepts, and it's worth being precise:

- A **consumer business failure** is the Inventory or Notification Lambda
  throwing an exception (e.g. the simulated-failure path, or a real bug).
- An **EventBridge target delivery failure** is EventBridge's own
  bookkeeping: it tried to invoke a target, that invocation didn't
  succeed, and (after retries) EventBridge routes the event to that
  target's DLQ.

For a Lambda target, a thrown exception directly causes a target delivery
failure — that's the mechanism this sample demonstrates. But different
target types have different failure semantics (an SQS target failing
usually means a permissions or throttling problem, not "business logic
failed," since SQS has no business logic to run). Don't generalize "one
consumer throws → the same thing happens everywhere."

---

## Event schemas

`schemas/order-created-v1.json` is a JSON Schema (draft 2020-12) describing
the `OrderCreated` business detail — the same shape as the `OrderCreatedV1`
TypeScript interface in `src/shared/events.ts`. It exists to:

- document the contract in a form both humans and tools can read,
- give producer and consumer teams something concrete to agree on,
- provide a foundation for future validation or code-generation tooling.

**This repository does not provision an AWS EventBridge Schema Registry**
resource. In production, EventBridge's built-in Schema Registry can
discover schemas from live bus traffic, or accept explicitly registered
schemas, and generate strongly-typed bindings. That's a reasonable next
step this project intentionally leaves out, to avoid adding infrastructure
that doesn't change how the core architecture reads. See
`docs/architecture.md` for more detail.

---

## Event versioning

`detail.version` is `"1.0"` for every event this project emits today.
Principles this project follows:

- **Prefer additive changes.** New optional fields don't require a version bump.
- **Consumers should tolerate fields they don't use.** Don't fail parsing on unknown fields.
- **Don't silently change a field's meaning.** That's a breaking change even if the type doesn't change.
- **Breaking changes may justify a new version** (`"2.0"`), potentially as a new `detail-type` so old and new consumers can coexist during migration.
- **Producers and consumers should agree on a stable contract** — that's what `schemas/order-created-v1.json` is for.

```json
// v1.0, as shipped
{ "version": "1.0", "orderId": "...", "total": 75 }
```

```json
// still v1.0 — additive, non-breaking
{ "version": "1.0", "orderId": "...", "total": 75, "salesChannel": "web" }
```

```json
// v2.0 — reserved for genuinely breaking changes
{ "version": "2.0", "orderId": "..." /* ... */ }
```

What happens when `OrderCreated` changes? Consider that Inventory only
reads `orderId` and `items`; Notification only reads `customerEmail`; and
the Audit queue effectively stores the whole event. A producer changing the
event should think about **all** of its consumers, not just the one that
prompted the change — this repository does not build an elaborate
migration framework, because for a system this size the discipline of
"prefer additive changes, version deliberately" is the actual lesson.

---

## Event ownership: events vs. commands

`OrderCreated` is a **domain event** owned by the order-producing side of
the system. It should be modeled around what happened, not around any one
consumer's internal implementation needs.

- **Event** — `OrderCreated`: *"This happened."* No expectation of a specific response.
- **Command** — a hypothetical `SendOrderConfirmationEmail`: *"Please do this."* Addressed to a specific handler.

This project only publishes events. Each consumer decides for itself
whether and how to react — the producer never issues a command to any of
them.

---

## EventBridge vs. direct Lambda invocation

**Direct invocation**

```text
Order Lambda
   |
   +--> Inventory Lambda
   +--> Notification Lambda
```

Advantages: simple, explicit, low conceptual overhead, useful for tightly
coordinated operations.

Disadvantages: producer must know consumers; adding consumers changes the
producer; the producer accumulates IAM permissions; stronger runtime and
deployment coupling; failure-handling logic tends to leak into the producer.

**EventBridge**

```text
Order Producer
       |
       v
   EventBridge
       |
   +---+---+
   |       |
   v       v
Consumer Consumer
```

Advantages: loose coupling, independent consumers, rule-based filtering,
easy fan-out, heterogeneous target types, consumers evolve independently.

Tradeoffs: eventual consistency; distributed tracing/debugging is harder;
event contracts need governance; more infrastructure overall; asynchronous
failure handling requires active monitoring.

Neither is universally better — they solve different problems. Direct
invocation is often the *right* choice for a small number of tightly
coordinated operations where synchronous confirmation matters.

---

## EventBridge vs. SQS

**SQS** — primary concern: *"Who should process this work?"*

```text
Producer
   |
   v
 Queue
   |
   v
Worker
```

Useful for: work queues, buffering, backpressure, controlled consumption,
durable asynchronous processing.

**EventBridge** — primary concern: *"Who is interested in this event?"*

```text
Producer
   |
   v
Event Bus
   |
   +--> Consumer A
   +--> Consumer B
   +--> Consumer C
```

Useful for: event routing, fan-out, integration, content-based filtering,
loose coupling between publishers and subscribers.

**They are complementary, not mutually exclusive** — this repository
proves it by using `EventBridge → SQS` for the Audit queue. EventBridge
decides *who* gets a copy of the event; SQS durably holds that copy for
whoever eventually drains it. You get EventBridge's routing/filtering *and*
SQS's durable buffering, each doing what it's actually good at.

---

## Comparison table

| Concern | Direct Lambda | SQS | EventBridge |
|---|---|---|---|
| Coupling | Higher | Moderate | Low |
| Fan-out | Manual | Not primary use | Native |
| Buffering | No | Strong | Not a worker queue |
| Backpressure | Limited | Strong | Different mechanism |
| Filtering | Application code | Limited / consumer-side | Rich event patterns |
| Multiple consumers | Manual | Requires architecture choices | Natural |
| Routing | Application code | Queue-oriented | Rule-driven |
| Primary pattern | RPC / function call | Work queue | Event bus |

---

## EventBridge target types

EventBridge rules can route matching events to several AWS target types,
including Lambda, SQS, Step Functions, SNS, API destinations, other
EventBridge buses, and various other supported AWS service targets. This
project only uses what it needs to teach the concept clearly:

```text
Lambda   (Inventory)
Lambda   (Notification)
SQS      (Audit, High-Value Orders)
```

No services were added purely to demonstrate every possible target type.

---

## Resources created

| Resource | Purpose |
|---|---|
| API Gateway REST API (`<stack-name>-orders-api`) | Public `POST /orders` endpoint |
| Order Producer Lambda | Validates requests, publishes `OrderCreated` |
| Custom EventBridge bus (`<stack-name>-orders`) | Routes events for this application, separate from the default bus |
| 4 EventBridge rules | Inventory, Notification, Audit, and the high-value educational filter |
| Inventory Lambda | Simulates reserving inventory |
| Notification Lambda | Simulates sending an order confirmation |
| Audit SQS queue | Durable copy of every `OrderCreated` event, no Lambda involved |
| High-value orders SQS queue | Educational-only content-filtering demo target |
| Inventory target DLQ (SQS) | Captures events EventBridge couldn't deliver to Inventory after retries |
| Notification target DLQ (SQS) | Same, for Notification |
| CloudWatch log groups (×3) | One per Lambda, 1-week retention, structured JSON-ish logs |
| 3 CloudWatch alarms | Inventory DLQ > 0, Notification DLQ > 0, Producer errors > 0 |

No schema-registry resources, archives, SNS topics, or authentication
resources are provisioned — see [Event schemas](#event-schemas) and
[What would change for production?](#what-would-change-for-production).

---

## Repository structure

```text
aws-cdk-event-driven-orders/
├── README.md
├── package.json / cdk.json / tsconfig.json / jest.config.js
│
├── bin/
│   └── aws-cdk-event-driven-orders.ts   # CDK app entry point
│
├── lib/
│   └── aws-cdk-event-driven-orders-stack.ts   # the entire stack
│
├── src/
│   ├── producer/handler.ts        # API Gateway -> EventBridge
│   ├── inventory/handler.ts       # EventBridge consumer
│   ├── notification/handler.ts    # EventBridge consumer
│   └── shared/events.ts           # OrderCreatedV1 contract + constants
│
├── schemas/
│   └── order-created-v1.json      # JSON Schema for the event detail
│
├── docs/
│   ├── architecture.md
│   ├── security.md
│   ├── cost-considerations.md
│   └── troubleshooting.md
│
├── website/
│   ├── index.html                 # static educational explainer
│   └── styles.css
│
└── test/
    ├── stack.test.ts              # CDK assertions on the synthesized template
    ├── producer-handler.test.ts
    ├── inventory-handler.test.ts
    ├── notification-handler.test.ts
    └── event-contract.test.ts
```

---

## Testing the system

After deploying (see [Deployment](#deployment)), grab the `ApiUrl` output.

**Normal order:**

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ]
  }'
```

**Simulate an Inventory failure:**

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 2, "unitPrice": 25 }
    ],
    "simulateFailure": "inventory"
  }'
```

**Trigger the high-value-order educational filter** (total >= 100):

```bash
curl -X POST "$API_URL/orders" \
  -H "Content-Type: application/json" \
  -d '{
    "customerId": "customer-123",
    "customerEmail": "demo@example.com",
    "items": [
      { "productId": "product-101", "quantity": 5, "unitPrice": 25 }
    ]
  }'
```

What to inspect afterward:

- **Producer Lambda logs** — CloudWatch Logs, `/aws/lambda/<stack-name>-order-producer`
- **Inventory Lambda logs** — `/aws/lambda/<stack-name>-inventory`
- **Notification Lambda logs** — `/aws/lambda/<stack-name>-notification`
- **Audit queue** — should contain a copy of every order:
  ```bash
  aws sqs receive-message --queue-url <AuditQueueUrl-output> --max-number-of-messages 10
  ```
- **Target DLQs** — should contain the failed order after retries are exhausted:
  ```bash
  aws sqs receive-message --queue-url <InventoryDlqUrl-output> --max-number-of-messages 10
  ```
- **EventBridge rules** — confirm state and pattern:
  ```bash
  aws events describe-rule --name <stack-name>-order-created-to-inventory --event-bus-name <stack-name>-orders
  ```
- **Lambda error metrics** — CloudWatch `AWS/Lambda` `Errors` metric per function.

See `docs/troubleshooting.md` for a full diagnosis guide.

---

## Deployment

```bash
npm install
npm run build
npm test
npx cdk synth
npx cdk diff
npx cdk deploy
```

If this is the first CDK deployment in this AWS account/region, bootstrap
it first (a one-time setup, not needed on every deploy):

```bash
npx cdk bootstrap
```

After `cdk deploy`, note the printed outputs — `ApiUrl`, `EventBusName`,
`EventBusArn`, `AuditQueueUrl`, `HighValueOrdersQueueUrl`, `InventoryDlqUrl`,
`NotificationDlqUrl` — you'll need `ApiUrl` for the curl commands above.

---

## Destruction

```bash
npx cdk destroy
```

All resources in this stack (Lambdas, the API, the event bus, the SQS
queues, and the CloudWatch log groups) are configured with a `DESTROY`
removal policy, appropriate for a disposable educational deployment — so
`cdk destroy` removes them cleanly rather than leaving orphaned resources
behind.

---

## What would change for production?

This sample is intentionally incomplete for production use. Implemented in
this sample vs. recommended for production:

| Area | Implemented here | Recommended for production |
|---|---|---|
| API auth | None | API key / IAM auth / Cognito / JWT authorizer |
| Rate limiting | None | API Gateway usage plans, WAF |
| Order persistence | None (simulated) | A real datastore, idempotent writes |
| Inventory / notification | Simulated, logged only | Real integrations, idempotent consumers |
| Event validation | Hand-rolled type checks | Schema validation against `schemas/order-created-v1.json` |
| Schema governance | JSON Schema file in-repo | EventBridge Schema Registry, formal ownership process |
| Correlation / tracing | Structured logs only | Correlation IDs, AWS X-Ray or equivalent distributed tracing |
| Observability | 3 basic CloudWatch alarms, no paging | Alarms wired to an actual on-call/paging system, dashboards |
| DLQ handling | Manual inspection | Documented replay procedure, automated alerting |
| Event archive/replay | **Not provisioned** | EventBridge Archive for recovery / replay-based testing |
| Environments | Single stack/account | Isolated dev/staging/prod buses, possibly cross-account |
| CI/CD | None | Automated build/test/deploy pipeline |
| Testing | Unit + CDK assertion tests | Integration tests, contract tests, load testing |
| PII handling | `customerEmail` flows through events/logs/DLQs unprotected | Minimize/redact PII, review retention on every place it lands |
| Encryption | AWS-managed default encryption | Customer-managed KMS keys where required |

See `docs/security.md` and `docs/cost-considerations.md` for more detail on
several of these.

---

## Architectural alternatives

- **Direct Lambda invocation** — best when a producer intentionally invokes one known operation and tight coupling is acceptable.
- **SQS** — best when durable buffering, backpressure, and work distribution across a worker pool are the central requirement.
- **SNS** — pub/sub fan-out, especially simple notification-style patterns; simpler filtering model than EventBridge.
- **EventBridge** (this project) — many independent systems reacting to domain facts, with rule-based routing.
- **Step Functions** — when you want orchestration (a coordinator explicitly sequencing steps) rather than choreography.
- **EventBridge Pipes** — worth knowing for point-to-point integrations where built-in filtering/transformation/enrichment can replace glue Lambdas. Not used in this sample.

This repository commits to one architecture — EventBridge choreography —
specifically so it stays easy to read end to end. See
`docs/architecture.md` for the orchestration-vs-choreography discussion in
more depth.

---

## Further reading

- [`docs/architecture.md`](docs/architecture.md) — deeper architectural detail, component responsibilities, versioning philosophy
- [`docs/security.md`](docs/security.md) — trust boundaries, IAM scoping, what's implemented vs. recommended
- [`docs/cost-considerations.md`](docs/cost-considerations.md) — why one order produces several billed operations
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — practical diagnosis steps
- [`website/index.html`](website/index.html) — visual walkthrough of everything above
