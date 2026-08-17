import type { EventBridgeEvent } from "aws-lambda";
import { handler } from "../src/notification/handler";
import { OrderCreatedV1 } from "../src/shared/events";

function orderCreatedEvent(
  detailOverrides: Partial<OrderCreatedV1> = {},
): EventBridgeEvent<"OrderCreated", OrderCreatedV1> {
  return {
    id: "event-id-2",
    version: "0",
    account: "123456789012",
    time: "2026-08-17T00:00:00Z",
    region: "us-east-1",
    resources: [],
    source: "sample.orders",
    "detail-type": "OrderCreated",
    detail: {
      version: "1.0",
      orderId: "order-2",
      customerId: "customer-123",
      customerEmail: "demo@example.com",
      total: 50,
      currency: "USD",
      items: [{ productId: "product-101", quantity: 2, unitPrice: 25 }],
      createdAt: "2026-08-17T00:00:00Z",
      ...detailOverrides,
    },
  };
}

describe("notification handler", () => {
  test("processes a normal OrderCreated event without throwing", async () => {
    await expect(handler(orderCreatedEvent(), {} as never, {} as never)).resolves.toBeUndefined();
  });

  test("throws a simulated failure when detail.simulateFailure === 'notification'", async () => {
    await expect(
      handler(orderCreatedEvent({ simulateFailure: "notification" }), {} as never, {} as never),
    ).rejects.toThrow("Simulated notification processing failure");
  });

  test("does not fail when simulateFailure targets a different consumer", async () => {
    await expect(
      handler(orderCreatedEvent({ simulateFailure: "inventory" }), {} as never, {} as never),
    ).resolves.toBeUndefined();
  });
});
