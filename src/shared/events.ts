/**
 * Shared event contract for the `sample.orders` domain.
 *
 * This file is intentionally small. It exists so the producer and the
 * consumers agree on the *shape* of the business event without sharing any
 * runtime code, database, or framework. In a larger organization this kind
 * of contract is usually published separately (a package, a schema
 * registry, a docs site) so that producer and consumer teams can evolve on
 * their own schedules.
 */

/** The custom EventBridge bus source used for every event this project emits. */
export const EVENT_SOURCE = "sample.orders";

/** The `detail-type` for the order-created domain event. */
export const ORDER_CREATED_DETAIL_TYPE = "OrderCreated";

/** A single line item on an order. */
export interface OrderItem {
  productId: string;
  quantity: number;
  unitPrice: number;
}

/**
 * `OrderCreated` business event detail, version 1.
 *
 * `version` is OUR schema version for this business contract. It is a
 * different concept from the EventBridge envelope's own `version` field
 * (which describes the PutEvents envelope format itself, not this payload).
 * See docs/architecture.md for the distinction.
 */
export interface OrderCreatedV1 {
  version: "1.0";
  orderId: string;
  customerId: string;
  customerEmail: string;
  total: number;
  currency: string;
  items: OrderItem[];
  createdAt: string;

  /**
   * Demo-only mechanism that lets callers deliberately make one consumer
   * fail, so readers can observe EventBridge retry and DLQ behavior.
   *
   * This is NOT a production pattern: real domain events should describe
   * facts, not carry instructions for how a consumer should misbehave.
   * See docs/architecture.md "Simulated failures" for the rationale.
   */
  simulateFailure?: "inventory" | "notification";
}
