import { randomUUID } from "node:crypto";
import type { APIGatewayProxyHandler, APIGatewayProxyResult } from "aws-lambda";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import {
  EVENT_SOURCE,
  ORDER_CREATED_DETAIL_TYPE,
  OrderCreatedV1,
  OrderItem,
} from "../shared/events";

const eventBridge = new EventBridgeClient({});

interface OrderRequestBody {
  customerId?: unknown;
  customerEmail?: unknown;
  items?: unknown;
  simulateFailure?: unknown;
}

function jsonResponse(statusCode: number, body: unknown): APIGatewayProxyResult {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

/**
 * Validates the incoming request and returns typed order items, or a list
 * of human-readable validation errors if the request is malformed.
 *
 * This is intentionally simple, hand-rolled validation. A real system
 * would likely use a schema validation library; we avoid adding one here
 * to keep the sample's dependency footprint small.
 */
function validate(body: OrderRequestBody): { items: OrderItem[]; errors: string[] } {
  const errors: string[] = [];

  if (typeof body.customerId !== "string" || body.customerId.trim() === "") {
    errors.push("customerId is required and must be a non-empty string");
  }
  if (typeof body.customerEmail !== "string" || body.customerEmail.trim() === "") {
    errors.push("customerEmail is required and must be a non-empty string");
  }

  const items: OrderItem[] = [];
  if (!Array.isArray(body.items) || body.items.length === 0) {
    errors.push("items is required and must be a non-empty array");
  } else {
    body.items.forEach((rawItem, index) => {
      const item = rawItem as Record<string, unknown>;
      if (typeof item?.productId !== "string" || item.productId.trim() === "") {
        errors.push(`items[${index}].productId is required and must be a string`);
      }
      if (typeof item?.quantity !== "number" || item.quantity <= 0) {
        errors.push(`items[${index}].quantity must be a positive number`);
      }
      if (typeof item?.unitPrice !== "number" || item.unitPrice < 0) {
        errors.push(`items[${index}].unitPrice must be a non-negative number`);
      }
      items.push({
        productId: item?.productId as string,
        quantity: item?.quantity as number,
        unitPrice: item?.unitPrice as number,
      });
    });
  }

  return { items, errors };
}

export const handler: APIGatewayProxyHandler = async (event) => {
  const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME ?? "";

  let body: OrderRequestBody;
  try {
    body = JSON.parse(event.body ?? "{}");
  } catch {
    return jsonResponse(400, { message: "Request body must be valid JSON." });
  }

  const { items, errors } = validate(body);
  if (errors.length > 0) {
    return jsonResponse(400, { message: "Invalid order request.", errors });
  }

  const simulateFailure =
    body.simulateFailure === "inventory" || body.simulateFailure === "notification"
      ? body.simulateFailure
      : undefined;

  const total = items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);

  const orderCreated: OrderCreatedV1 = {
    version: "1.0",
    orderId: randomUUID(),
    customerId: body.customerId as string,
    customerEmail: body.customerEmail as string,
    total,
    currency: "USD",
    items,
    createdAt: new Date().toISOString(),
    ...(simulateFailure ? { simulateFailure } : {}),
  };

  // The producer publishes a fact ("this order was created") to the custom
  // event bus. It does not know, and does not need to know, which Lambdas
  // or queues are subscribed via EventBridge rules downstream.
  const result = await eventBridge.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: EVENT_SOURCE,
          DetailType: ORDER_CREATED_DETAIL_TYPE,
          Detail: JSON.stringify(orderCreated),
        },
      ],
    }),
  );

  if (result.FailedEntryCount && result.FailedEntryCount > 0) {
    console.error("Failed to publish OrderCreated event", {
      orderId: orderCreated.orderId,
      entries: result.Entries,
    });
    return jsonResponse(502, {
      message: "Failed to publish OrderCreated event.",
      orderId: orderCreated.orderId,
    });
  }

  console.log("Published OrderCreated event", {
    orderId: orderCreated.orderId,
    eventVersion: orderCreated.version,
    total: orderCreated.total,
    eventBridgeEventId: result.Entries?.[0]?.EventId,
  });

  // 202 Accepted: the API confirms the event was accepted for publishing.
  // It does NOT mean every downstream consumer has finished (or even
  // started) its own work — those reactions happen independently.
  return jsonResponse(202, {
    orderId: orderCreated.orderId,
    status: "accepted",
    message: "OrderCreated event published.",
  });
};
