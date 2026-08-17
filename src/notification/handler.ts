import type { EventBridgeHandler } from "aws-lambda";
import { OrderCreatedV1 } from "../shared/events";

const CONSUMER_NAME = "notification";

/**
 * Simulates sending an order confirmation notification.
 *
 * Like the Inventory consumer, this Lambda is wired up entirely through an
 * independent EventBridge rule. It reacts to the same `OrderCreated` fact
 * without any coordination with, or knowledge of, the Inventory Lambda.
 */
export const handler: EventBridgeHandler<"OrderCreated", OrderCreatedV1, void> = async (event) => {
  const order = event.detail;

  console.log("Notification consumer received OrderCreated", {
    consumer: CONSUMER_NAME,
    eventId: event.id,
    orderId: order.orderId,
    eventVersion: order.version,
  });

  console.log("Preparing notification", {
    consumer: CONSUMER_NAME,
    orderId: order.orderId,
    customerEmail: order.customerEmail,
  });

  // Demo-only hook: see src/inventory/handler.ts for why this exists and
  // why it is not a production pattern.
  if (order.simulateFailure === "notification") {
    console.error("Simulated notification processing failure", {
      consumer: CONSUMER_NAME,
      orderId: order.orderId,
    });
    throw new Error("Simulated notification processing failure");
  }

  console.log("Notification simulated successfully", {
    consumer: CONSUMER_NAME,
    orderId: order.orderId,
  });
};
