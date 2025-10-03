#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { PersonalBestStack } from "../lib/personal-best-stack";

const app = new cdk.App();
new PersonalBestStack(app, "PersonalBestStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "eu-west-2", // London; change if needed
  },
});
