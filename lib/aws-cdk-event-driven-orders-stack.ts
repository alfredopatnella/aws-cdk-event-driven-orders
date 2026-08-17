import * as path from "node:path";
import * as cdk from "aws-cdk-lib/core";
import { Construct } from "constructs";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sqs from "aws-cdk-lib/aws-sqs";

import { EVENT_SOURCE, ORDER_CREATED_DETAIL_TYPE } from "../src/shared/events";

/**
 * Demo-friendly EventBridge target retry configuration.
 *
 * These values are chosen so a reader can trigger a simulated failure and
 * see it fail out to a target DLQ within a couple of minutes, rather than
 * waiting on the 24-hour / 185-attempt AWS defaults. See docs/architecture.md
 * "Retries and target dead-letter queues" for what these numbers mean.
 */
const TARGET_RETRY_ATTEMPTS = 2;
const TARGET_MAX_EVENT_AGE = cdk.Duration.minutes(30);

/** Threshold used by the educational "high-value order" content-filtering rule. */
const HIGH_VALUE_ORDER_THRESHOLD = 100;

const LOG_RETENTION = logs.RetentionDays.ONE_WEEK;

export class AwsCdkEventDrivenOrdersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------------
    // Custom EventBridge event bus
    //
    // A dedicated bus (rather than the account's default bus) gives this
    // application its own namespace for rules, its own IAM scoping surface,
    // and keeps its domain events separate from AWS service events that
    // land on the default bus.
    // ---------------------------------------------------------------------
    const eventBus = new events.EventBus(this, "OrdersEventBus", {
      eventBusName: `${this.stackName}-orders`,
    });

    // ---------------------------------------------------------------------
    // Dead-letter queues for EventBridge Lambda targets.
    //
    // These are EventBridge TARGET DLQs: they receive an event only after
    // EventBridge itself exhausts its retry attempts trying to invoke a
    // specific target. They are unrelated to any SQS consumer's own
    // redrive policy (there is no consumer polling these DLQs in this
    // sample; a real one could be added to inspect/replay failed events).
    // ---------------------------------------------------------------------
    const inventoryDlq = new sqs.Queue(this, "InventoryTargetDlq", {
      queueName: `${this.stackName}-inventory-target-dlq`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const notificationDlq = new sqs.Queue(this, "NotificationTargetDlq", {
      queueName: `${this.stackName}-notification-target-dlq`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------------
    // Audit log queue.
    //
    // This is a direct EventBridge -> SQS target: EventBridge itself
    // enqueues a copy of every matching event, with no Lambda in between.
    // It demonstrates that EventBridge targets are not limited to compute.
    // An independent audit processor could poll this queue later without
    // any change to the producer or the other consumers.
    // ---------------------------------------------------------------------
    const auditQueue = new sqs.Queue(this, "AuditLogQueue", {
      queueName: `${this.stackName}-audit-log`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Purely educational extra target: demonstrates EventBridge
    // content-based filtering (detail.total >= threshold) without adding a
    // fourth Lambda consumer. It is not part of the "core" three-consumer
    // fan-out (Inventory / Notification / Audit) shown in the architecture
    // diagrams — see README "Event filtering" for what it's for.
    const highValueOrdersQueue = new sqs.Queue(this, "HighValueOrdersQueue", {
      queueName: `${this.stackName}-high-value-orders`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------------
    // Order Producer Lambda (API Gateway -> Producer -> EventBridge)
    // ---------------------------------------------------------------------
    const producerFn = new NodejsFunction(this, "OrderProducerFunction", {
      functionName: `${this.stackName}-order-producer`,
      entry: path.join(__dirname, "../src/producer/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "OrderProducerLogGroup", {
        logGroupName: `/aws/lambda/${this.stackName}-order-producer`,
        retention: LOG_RETENTION,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        EVENT_BUS_NAME: eventBus.eventBusName,
      },
    });

    // The producer may only publish to THIS bus - it is not granted
    // account-wide events:PutEvents access.
    eventBus.grantPutEventsTo(producerFn);

    // ---------------------------------------------------------------------
    // API Gateway: POST /orders -> Order Producer Lambda
    //
    // The API's only job is to accept the HTTP request and hand it to the
    // producer. It does not know about Inventory, Notification, or Audit.
    // ---------------------------------------------------------------------
    const api = new apigateway.RestApi(this, "OrdersApi", {
      restApiName: `${this.stackName}-orders-api`,
      description: "Accepts simulated orders and publishes OrderCreated events.",
      deployOptions: {
        stageName: "prod",
      },
    });

    const orders = api.root.addResource("orders");
    orders.addMethod("POST", new apigateway.LambdaIntegration(producerFn));

    // ---------------------------------------------------------------------
    // Inventory consumer
    // ---------------------------------------------------------------------
    const inventoryFn = new NodejsFunction(this, "InventoryFunction", {
      functionName: `${this.stackName}-inventory`,
      entry: path.join(__dirname, "../src/inventory/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "InventoryLogGroup", {
        logGroupName: `/aws/lambda/${this.stackName}-inventory`,
        retention: LOG_RETENTION,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // ---------------------------------------------------------------------
    // Notification consumer
    // ---------------------------------------------------------------------
    const notificationFn = new NodejsFunction(this, "NotificationFunction", {
      functionName: `${this.stackName}-notification`,
      entry: path.join(__dirname, "../src/notification/handler.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(10),
      logGroup: new logs.LogGroup(this, "NotificationLogGroup", {
        logGroupName: `/aws/lambda/${this.stackName}-notification`,
        retention: LOG_RETENTION,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // ---------------------------------------------------------------------
    // EventBridge rules: fan-out from a single OrderCreated event.
    //
    // Each rule is evaluated independently by EventBridge. The producer
    // above has no reference to any of these rules, targets, or Lambdas -
    // adding, removing, or changing a rule never requires a producer
    // deployment.
    // ---------------------------------------------------------------------
    const baseOrderCreatedPattern: events.EventPattern = {
      source: [EVENT_SOURCE],
      detailType: [ORDER_CREATED_DETAIL_TYPE],
    };

    new events.Rule(this, "InventoryRule", {
      ruleName: `${this.stackName}-order-created-to-inventory`,
      description: "Routes every OrderCreated event to the Inventory consumer.",
      eventBus,
      eventPattern: baseOrderCreatedPattern,
      targets: [
        new targets.LambdaFunction(inventoryFn, {
          deadLetterQueue: inventoryDlq,
          retryAttempts: TARGET_RETRY_ATTEMPTS,
          maxEventAge: TARGET_MAX_EVENT_AGE,
        }),
      ],
    });

    new events.Rule(this, "NotificationRule", {
      ruleName: `${this.stackName}-order-created-to-notification`,
      description: "Routes every OrderCreated event to the Notification consumer.",
      eventBus,
      eventPattern: baseOrderCreatedPattern,
      targets: [
        new targets.LambdaFunction(notificationFn, {
          deadLetterQueue: notificationDlq,
          retryAttempts: TARGET_RETRY_ATTEMPTS,
          maxEventAge: TARGET_MAX_EVENT_AGE,
        }),
      ],
    });

    new events.Rule(this, "AuditRule", {
      ruleName: `${this.stackName}-order-created-to-audit`,
      description: "Routes every OrderCreated event to the Audit SQS queue.",
      eventBus,
      eventPattern: baseOrderCreatedPattern,
      targets: [new targets.SqsQueue(auditQueue)],
    });

    // Educational rule: identical source/detail-type match PLUS a
    // content-based filter on detail.total. Demonstrates that filtering
    // logic lives in the EventBridge rule, not in the producer's code.
    new events.Rule(this, "HighValueOrderRule", {
      ruleName: `${this.stackName}-high-value-order-created`,
      description:
        "Educational rule: routes only OrderCreated events with detail.total >= " +
        `${HIGH_VALUE_ORDER_THRESHOLD} to a dedicated queue, demonstrating content-based filtering.`,
      eventBus,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: [ORDER_CREATED_DETAIL_TYPE],
        detail: {
          total: [{ numeric: [">=", HIGH_VALUE_ORDER_THRESHOLD] }],
        },
      },
      targets: [new targets.SqsQueue(highValueOrdersQueue)],
    });

    // ---------------------------------------------------------------------
    // CloudWatch alarms
    //
    // A small, meaningful set: alert when EventBridge could not deliver to
    // a Lambda target after retries (message landed in a target DLQ), and
    // when the producer itself starts erroring. No SNS topics or external
    // notification integrations are wired up - see docs/security.md and
    // the README "What would change for production?" section.
    // ---------------------------------------------------------------------
    new cloudwatch.Alarm(this, "InventoryDlqAlarm", {
      alarmName: `${this.stackName}-inventory-dlq-messages`,
      alarmDescription: "Inventory target DLQ has at least one undelivered OrderCreated event.",
      metric: inventoryDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
        statistic: "Maximum",
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    new cloudwatch.Alarm(this, "NotificationDlqAlarm", {
      alarmName: `${this.stackName}-notification-dlq-messages`,
      alarmDescription: "Notification target DLQ has at least one undelivered OrderCreated event.",
      metric: notificationDlq.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
        statistic: "Maximum",
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    new cloudwatch.Alarm(this, "ProducerErrorsAlarm", {
      alarmName: `${this.stackName}-producer-errors`,
      alarmDescription: "Order Producer Lambda is returning errors.",
      metric: producerFn.metricErrors({
        period: cdk.Duration.minutes(5),
        statistic: "Sum",
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // ---------------------------------------------------------------------
    // Outputs
    // ---------------------------------------------------------------------
    new cdk.CfnOutput(this, "ApiUrl", { value: api.url });
    new cdk.CfnOutput(this, "EventBusName", { value: eventBus.eventBusName });
    new cdk.CfnOutput(this, "EventBusArn", { value: eventBus.eventBusArn });
    new cdk.CfnOutput(this, "AuditQueueUrl", { value: auditQueue.queueUrl });
    new cdk.CfnOutput(this, "HighValueOrdersQueueUrl", { value: highValueOrdersQueue.queueUrl });
    new cdk.CfnOutput(this, "InventoryDlqUrl", { value: inventoryDlq.queueUrl });
    new cdk.CfnOutput(this, "NotificationDlqUrl", { value: notificationDlq.queueUrl });
  }
}
