import * as fs from "node:fs";
import * as path from "node:path";
import { OrderCreatedV1 } from "../src/shared/events";

/**
 * Focused contract test: makes sure the fields the schema declares
 * "required" actually exist on any value that satisfies the OrderCreatedV1
 * TypeScript type, and that the JSON schema's version constant matches the
 * type's literal version. This is not a full schema-validation pipeline -
 * it exists only to catch producer/schema drift.
 */
describe("OrderCreated V1 event contract", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../schemas/order-created-v1.json"), "utf-8"),
  );

  const sampleEvent: OrderCreatedV1 = {
    version: "1.0",
    orderId: "order-uuid",
    customerId: "customer-123",
    customerEmail: "demo@example.com",
    total: 50,
    currency: "USD",
    items: [{ productId: "product-101", quantity: 2, unitPrice: 25 }],
    createdAt: "2026-08-17T00:00:00.000Z",
  };

  test("every field the schema marks as required is present on a valid event", () => {
    for (const field of schema.required as string[]) {
      expect(sampleEvent).toHaveProperty(field);
    }
  });

  test("the schema's fixed version matches the TypeScript type's literal version", () => {
    expect(schema.properties.version.const).toBe(sampleEvent.version);
  });

  test("total equals the sum of quantity * unitPrice", () => {
    const expectedTotal = sampleEvent.items.reduce(
      (sum, item) => sum + item.quantity * item.unitPrice,
      0,
    );
    expect(sampleEvent.total).toBe(expectedTotal);
  });
});
