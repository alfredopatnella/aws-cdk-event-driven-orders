# Cost Considerations

🌐 Language: **English** | [Español](es/cost-considerations.md)

This project uses entirely pay-per-use services (API Gateway, Lambda,
EventBridge, SQS, CloudWatch). There is no idle-cost compute — nothing runs
when no orders are being submitted. **This document does not quote current
prices**, since AWS pricing changes over time and by region; always check
the [AWS Pricing pages](https://aws.amazon.com/pricing/) for current rates
before estimating a real workload.

## Why one order costs more than "one request"

A single `POST /orders` fans out into several billed operations:

```text
1 API Gateway request
1 Order Producer Lambda invocation
1 EventBridge PutEvents call
4 EventBridge rule evaluations (inventory, notification, audit, high-value)
  -> 2 Lambda target deliveries  (Inventory, Notification)
  -> 1 SQS target delivery       (Audit — always matches)
  -> 1 SQS target delivery, conditionally (High-value — only if total >= 100)
2 consumer Lambda invocations    (Inventory, Notification)
1-2 SQS messages enqueued        (Audit always; High-value only for total >= 100)
CloudWatch Logs ingestion + storage for 3 Lambdas' log output
```

This is the direct, visible cost of the fan-out pattern: one producer
action can trigger several billed downstream operations. That's an
intentional tradeoff for the architectural benefits described in the
README, not a hidden inefficiency — but it's worth understanding when
estimating cost at scale, since it doesn't map 1:1 with "API requests."

## A conceptual scenario: 10,000 orders/month

Using the operation counts above, 10,000 orders/month translates to
roughly:

| Resource | Approximate monthly volume |
|---|---|
| API Gateway requests | 10,000 |
| Order Producer Lambda invocations | 10,000 |
| EventBridge `PutEvents` calls | 10,000 |
| EventBridge rule matches (4 rules × 10,000, minus non-matching high-value cases) | ~30,000–40,000 |
| Inventory Lambda invocations | 10,000 |
| Notification Lambda invocations | 10,000 |
| SQS messages (Audit) | 10,000 |
| SQS messages (High-value orders, conditional) | depends on how many orders total >= 100 |
| CloudWatch Logs entries | proportional to 3 Lambdas × 10,000 invocations, each producing a handful of log lines |

Retries change this picture too: every simulated (or real) target failure
adds up to 2 extra delivery attempts per the retry policy configured in
`lib/aws-cdk-event-driven-orders-stack.ts` (`maximumRetryAttempts: 2`)
before landing in a target DLQ. A consumer that fails frequently in
production is not just an availability problem — it's a cost multiplier on
that target's invocations.

## What's cheap to add, and what isn't, in this architecture

- Adding another EventBridge rule/consumer for `OrderCreated` (see the
  README's "Multiple consumers" section) adds one more rule evaluation and
  one more target delivery per event — it does **not** require changing or
  redeploying the producer, and does not multiply the producer's own cost.
- CloudWatch alarms (3 in this stack) and log retention (1 week, applied
  via `RetentionDays.ONE_WEEK` on each Lambda's log group) are priced
  independently of Lambda invocation cost and are typically a small
  fraction of overall spend for a workload this size, but they are not
  free — check current CloudWatch pricing for alarm and log ingestion/
  storage rates.
- This project does not provision an EventBridge Archive (see
  docs/architecture.md and the README's production considerations) —
  enabling event archiving/replay would add its own storage cost, scaled
  by event volume and retention period.

## Bottom line

Estimate cost from actual expected order volume and current AWS pricing,
not from this document. The purpose here is to make sure the *shape* of
the cost (one order -> many billed operations, several of which are
independent of each other) is understood before you multiply by a unit
price.
