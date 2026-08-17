import type { EventBridgeHandler } from "aws-lambda";
import { OrderCreatedV1 } from "../shared/events";

const CONSUMER_NAME = "inventory";

/**
 * Simulates reserving inventory for a newly created order.
 *
 * This consumer is invoked directly by an EventBridge rule target — the
 * Order Producer Lambda never calls it. It only knows that it subscribed
 * to `OrderCreated` events on the custom event bus; it has no awareness of
 * the Notification Lambda or the Audit queue.
 */
export const handler: EventBridgeHandler<"OrderCreated", OrderCreatedV1, void> = async (event) => {
  const order = event.detail;

  console.log("Inventory consumer received OrderCreated", {
    consumer: CONSUMER_NAME,
    eventId: event.id,
    orderId: order.orderId,
    eventVersion: order.version,
  });

  console.log("Checking inventory", {
    consumer: CONSUMER_NAME,
    orderId: order.orderId,
    itemCount: order.items.length,
  });

  // Demo-only hook: lets callers deliberately trigger a target invocation
  // failure so readers can observe EventBridge's retry/DLQ behavior. Real
  // consumers should never key business logic off a field like this.
  if (order.simulateFailure === "inventory") {
    console.error("Simulated inventory processing failure", {
      consumer: CONSUMER_NAME,
      orderId: order.orderId,
    });
    throw new Error("Simulated inventory processing failure");
  }

  console.log("Inventory reservation simulated successfully", {
    consumer: CONSUMER_NAME,
    orderId: order.orderId,
  });
};
