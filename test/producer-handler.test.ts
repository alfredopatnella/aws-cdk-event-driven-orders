import type { APIGatewayProxyEvent } from "aws-lambda";

// The mock owns its own `send` jest.fn() and exposes it on the mocked
// module's namespace. Referencing an outer variable from inside a
// jest.mock() factory is fragile because of import/require hoisting; this
// pattern sidesteps that entirely.
jest.mock("@aws-sdk/client-eventbridge", () => {
  const send = jest.fn();
  return {
    __mockSend: send,
    EventBridgeClient: jest.fn().mockImplementation(() => ({ send })),
    PutEventsCommand: jest.fn().mockImplementation((input) => ({ input })),
  };
});

process.env.EVENT_BUS_NAME = "test-orders-bus";

// Imported after the mock and env var are set up, since the module wires up
// the EventBridge client at import time.
import { handler } from "../src/producer/handler";
import * as EventBridgeMock from "@aws-sdk/client-eventbridge";

const sendMock = (EventBridgeMock as unknown as { __mockSend: jest.Mock }).__mockSend;

function apiEvent(body: unknown): APIGatewayProxyEvent {
  return { body: JSON.stringify(body) } as unknown as APIGatewayProxyEvent;
}

const validOrder = {
  customerId: "customer-123",
  customerEmail: "demo@example.com",
  items: [
    { productId: "product-101", quantity: 2, unitPrice: 25 },
    { productId: "product-202", quantity: 1, unitPrice: 10 },
  ],
};

beforeEach(() => {
  sendMock.mockReset();
  sendMock.mockResolvedValue({ FailedEntryCount: 0, Entries: [{ EventId: "event-1" }] });
});

describe("producer handler", () => {
  test("accepts a valid order, publishes OrderCreated, and returns 202", async () => {
    const result = await handler(apiEvent(validOrder), {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(202);
    const parsed = JSON.parse(response.body);
    expect(parsed.status).toBe("accepted");
    expect(typeof parsed.orderId).toBe("string");

    expect(sendMock).toHaveBeenCalledTimes(1);
    const command = sendMock.mock.calls[0][0];
    const entry = command.input.Entries[0];
    expect(entry.EventBusName).toBe("test-orders-bus");
    expect(entry.Source).toBe("sample.orders");
    expect(entry.DetailType).toBe("OrderCreated");

    const detail = JSON.parse(entry.Detail);
    expect(detail.version).toBe("1.0");
    expect(detail.orderId).toBe(parsed.orderId);
    expect(detail.total).toBe(60);
    expect(detail.currency).toBe("USD");
    expect(detail.items).toHaveLength(2);
  });

  test("calculates total as sum of quantity * unitPrice across items", async () => {
    await handler(apiEvent(validOrder), {} as never, {} as never);
    const entry = sendMock.mock.calls[0][0].input.Entries[0];
    const detail = JSON.parse(entry.Detail);
    expect(detail.total).toBe(2 * 25 + 1 * 10);
  });

  test("rejects a request missing required fields with 400 and no PutEvents call", async () => {
    const result = await handler(apiEvent({ items: [] }), {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(400);
    const parsed = JSON.parse(response.body);
    expect(parsed.errors.length).toBeGreaterThan(0);
    expect(sendMock).not.toHaveBeenCalled();
  });

  test("rejects malformed JSON with 400", async () => {
    const event = { body: "{not json" } as unknown as APIGatewayProxyEvent;
    const result = await handler(event, {} as never, {} as never);
    expect((result as { statusCode: number }).statusCode).toBe(400);
  });

  test("passes simulateFailure through into the event detail when provided", async () => {
    await handler(apiEvent({ ...validOrder, simulateFailure: "inventory" }), {} as never, {} as never);
    const entry = sendMock.mock.calls[0][0].input.Entries[0];
    const detail = JSON.parse(entry.Detail);
    expect(detail.simulateFailure).toBe("inventory");
  });
});
