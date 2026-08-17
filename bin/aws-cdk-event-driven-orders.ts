#!/usr/bin/env node
import * as cdk from "aws-cdk-lib/core";
import { AwsCdkEventDrivenOrdersStack } from "../lib/aws-cdk-event-driven-orders-stack";

const app = new cdk.App();

new AwsCdkEventDrivenOrdersStack(app, "AwsCdkEventDrivenOrdersStack", {
  /* If you don't specify 'env', this stack will be environment-agnostic.
   * Account/Region-dependent features and context lookups will not work,
   * but a single synthesized template can be deployed anywhere. */

  /* Uncomment to pin this stack to the account/region implied by your
   * current AWS CLI configuration. */
  // env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
});
