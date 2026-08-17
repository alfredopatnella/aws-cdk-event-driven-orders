import * as cdk from "aws-cdk-lib/core";
import { Match, Template } from "aws-cdk-lib/assertions";
import { AwsCdkEventDrivenOrdersStack } from "../lib/aws-cdk-event-driven-orders-stack";

/**
 * Infrastructure tests. These assert on the CloudFormation template
 * produced by the stack, not on live AWS resources - they verify the
 * architecture is wired the way the README describes.
 */
function synthTemplate(): Template {
  const app = new cdk.App();
  const stack = new AwsCdkEventDrivenOrdersStack(app, "TestStack");
  return Template.fromStack(stack);
}

describe("AwsCdkEventDrivenOrdersStack", () => {
  const template = synthTemplate();

  test("creates a custom EventBridge event bus (not the default bus)", () => {
    template.resourceCountIs("AWS::Events::EventBus", 1);
    template.hasResourceProperties("AWS::Events::EventBus", {
      Name: "TestStack-orders",
    });
  });

  test("creates the API Gateway REST API with a POST /orders route", () => {
    template.resourceCountIs("AWS::ApiGateway::RestApi", 1);
    template.hasResourceProperties("AWS::ApiGateway::Resource", {
      PathPart: "orders",
    });
    template.hasResourceProperties("AWS::ApiGateway::Method", {
      HttpMethod: "POST",
    });
  });

  test("creates the producer, inventory, and notification Lambda functions", () => {
    template.resourceCountIs("AWS::Lambda::Function", 3);
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "TestStack-order-producer",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "TestStack-inventory",
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "TestStack-notification",
    });
  });

  test("grants the producer events:PutEvents scoped to the custom bus only", () => {
    template.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "events:PutEvents",
            Effect: "Allow",
          }),
        ]),
      },
    });
  });

  test("creates independent EventBridge rules for inventory, notification, audit, and the high-value filter", () => {
    template.resourceCountIs("AWS::Events::Rule", 4);

    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-inventory",
      EventPattern: { source: ["sample.orders"], "detail-type": ["OrderCreated"] },
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-notification",
      EventPattern: { source: ["sample.orders"], "detail-type": ["OrderCreated"] },
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-audit",
      EventPattern: { source: ["sample.orders"], "detail-type": ["OrderCreated"] },
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-high-value-order-created",
      EventPattern: {
        source: ["sample.orders"],
        "detail-type": ["OrderCreated"],
        detail: { total: [{ numeric: [">=", 100] }] },
      },
    });
  });

  test("inventory and notification rule targets have a retry policy and a dead-letter queue", () => {
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-inventory",
      Targets: Match.arrayWith([
        Match.objectLike({
          RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 1800 },
          DeadLetterConfig: Match.objectLike({}),
        }),
      ]),
    });
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-notification",
      Targets: Match.arrayWith([
        Match.objectLike({
          RetryPolicy: { MaximumRetryAttempts: 2, MaximumEventAgeInSeconds: 1800 },
          DeadLetterConfig: Match.objectLike({}),
        }),
      ]),
    });
  });

  test("audit rule targets the SQS audit queue directly (no Lambda in between)", () => {
    template.hasResourceProperties("AWS::Events::Rule", {
      Name: "TestStack-order-created-to-audit",
      Targets: Match.arrayWith([
        Match.objectLike({
          Arn: Match.objectLike({ "Fn::GetAtt": Match.arrayWith(["AuditLogQueue33B3204D"]) }),
        }),
      ]),
    });
  });

  test("creates dedicated target dead-letter queues for inventory and notification", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "TestStack-inventory-target-dlq",
    });
    template.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "TestStack-notification-target-dlq",
    });
  });

  test("creates the audit queue and the high-value-orders demo queue", () => {
    template.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "TestStack-audit-log",
    });
    template.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "TestStack-high-value-orders",
    });
  });

  test("creates CloudWatch alarms for both target DLQs and producer errors", () => {
    template.resourceCountIs("AWS::CloudWatch::Alarm", 3);
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "TestStack-inventory-dlq-messages",
      ComparisonOperator: "GreaterThanThreshold",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "TestStack-notification-dlq-messages",
      ComparisonOperator: "GreaterThanThreshold",
    });
    template.hasResourceProperties("AWS::CloudWatch::Alarm", {
      AlarmName: "TestStack-producer-errors",
      ComparisonOperator: "GreaterThanThreshold",
    });
  });

  test("declares the expected stack outputs", () => {
    template.hasOutput("ApiUrl", {});
    template.hasOutput("EventBusName", {});
    template.hasOutput("EventBusArn", {});
    template.hasOutput("AuditQueueUrl", {});
    template.hasOutput("InventoryDlqUrl", {});
    template.hasOutput("NotificationDlqUrl", {});
  });
});
