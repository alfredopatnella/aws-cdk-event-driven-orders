# Security

🌐 Language: **English** | [Español](es/security.md)

This is a teaching sample, not a hardened production system. This document
is explicit about what is and isn't implemented so you don't mistake one
for the other.

## Trust boundaries

```text
Internet (untrusted)
   |
   v
API Gateway  ── public HTTPS endpoint, no authentication
   |
   v
Order Producer Lambda ── trusted AWS execution environment
   |
   v
OrdersEventBus (custom EventBridge bus) ── trusted, IAM-scoped
   |
   +--> Inventory Lambda ── trusted
   +--> Notification Lambda ── trusted
   +--> Audit / High-value SQS queues ── trusted, IAM-scoped
```

The only boundary crossing from an untrusted network into this system is
`POST /orders`. Everything past that point runs under IAM-controlled AWS
service-to-service permissions.

## Security controls implemented in this sample

- **Least-privilege `PutEvents` grant.** The producer's IAM role is granted
  `events:PutEvents` scoped to `OrdersEventBus`'s ARN specifically (via
  `eventBus.grantPutEventsTo(producerFn)`), not to every bus in the account.
- **Per-function execution roles.** Each Lambda (producer, inventory,
  notification) gets its own CDK-generated execution role — no shared,
  overly-broad role.
- **EventBridge-to-target permissions are scoped per rule/target.** CDK
  generates a distinct `AWS::Lambda::Permission` per rule so only the
  specific rule's ARN can invoke each Lambda, and a queue policy statement
  scoped to the specific rule ARN for the SQS targets.
- **Encryption in transit.** API Gateway, Lambda, EventBridge, and SQS are
  all accessed over TLS by default; this project does not disable that.
- **Encryption at rest.** All data at rest here (Lambda environment
  variables, SQS queue contents, CloudWatch Logs) uses the AWS-managed
  default encryption for each service. No customer-managed KMS keys are
  configured.
- **CloudWatch logging.** Every Lambda writes structured logs (see
  "Structured logging" below) to its own CDK-managed log group with a
  1-week retention policy, so log data doesn't accumulate indefinitely.
- **Removal policies set to `DESTROY`.** Queues and log groups are
  configured to be deleted with the stack, appropriate for a disposable
  demo environment — see "Destruction" in the README.

## Security controls recommended for production

This sample deliberately omits the following. Don't deploy it as-is for
anything handling real customer data.

- **API authentication/authorization.** `POST /orders` currently accepts
  any request with no API key, IAM auth, Cognito authorizer, or JWT
  validation. Production APIs should require one of these (API Gateway
  supports all of them natively).
- **Abuse / rate limiting.** No usage plan or throttling is configured.
  API Gateway usage plans and WAF would be the natural additions.
- **Input validation beyond basic type checks.** The producer does
  hand-rolled structural validation; production systems typically want a
  schema validator (e.g. against `schemas/order-created-v1.json`) plus
  stricter bounds (max item count, max quantity, currency allow-list).
- **PII handling for `customerEmail`.** This field flows through the event,
  into Notification's logs, and would land in the audit queue and any DLQ.
  Production systems should minimize what PII rides in an event payload,
  consider field-level encryption or tokenization, and set explicit
  retention/redaction policies on anywhere it's logged or queued.
- **KMS customer-managed keys.** For regulated workloads, encrypt SQS
  queues and log groups with a customer-managed KMS key so you control key
  rotation and access policy independently of AWS defaults.
- **DLQ data exposure.** A target DLQ contains a full copy of an event that
  failed delivery — including `customerEmail`. Treat DLQ read access as
  sensitive; scope IAM access to it as tightly as to the primary data path,
  and include it in any PII inventory/retention review.
- **Idempotent consumers.** Because EventBridge can redeliver on retry,
  production consumers should be idempotent (e.g. keyed on `orderId` and
  the EventBridge event `id`) to tolerate at-least-once delivery safely.
- **Cross-account / cross-environment isolation.** This sample deploys one
  bus in one account. Production setups commonly isolate dev/staging/prod
  event buses, and may use cross-account event bus permissions for
  multi-account architectures.
- **Centralized/aggregated observability and alarm routing.** The alarms in
  this stack have no action attached (no SNS topic, no paging integration)
  intentionally — see docs/cost-considerations.md and the README. A real
  operational setup should route these to an on-call system.

## A note on the `simulateFailure` field

`OrderCreatedV1.simulateFailure` is a **demo-only mechanism** that lets a
caller instruct the Inventory or Notification consumer to throw, purely so
you can observe EventBridge's retry/DLQ behavior (see docs/architecture.md).
Encoding "do X wrong" instructions inside a domain event is not a pattern
to carry into production — a real event should only ever describe a fact
that happened, never carry behavioral instructions for a consumer.
