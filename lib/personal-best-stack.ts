import { Aws, Duration, RemovalPolicy, Stack, StackProps } from "aws-cdk-lib";
import { Construct } from "constructs";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as authorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as lambda from "aws-cdk-lib/aws-lambda";

export class PersonalBestStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // 1) Cognito user pool + client (email sign-in)
    const userPool = new cognito.UserPool(this, "PBUserPool", {
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      standardAttributes: { email: { required: true, mutable: false } },
      removalPolicy: RemovalPolicy.DESTROY, // dev; change to RETAIN in prod
    });

    const userPoolClient = new cognito.UserPoolClient(
      this,
      "PBUserPoolClient",
      {
        userPool,
        authFlows: { userSrp: true, userPassword: true },
        generateSecret: false,
      }
    );

    // 2) DynamoDB table
    const table = new dynamodb.Table(this, "PBData", {
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY, // dev
    });

    // Delta sync GSI
    table.addGlobalSecondaryIndex({
      indexName: "UserUpdatedAtIndex",
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "updatedAt", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Workouts by time (range queries)
    table.addGlobalSecondaryIndex({
      indexName: "WorkoutByTime",
      partitionKey: { name: "etypeUser", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "startEpoch", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // PRs by exercise
    table.addGlobalSecondaryIndex({
      indexName: "PRByExercise",
      partitionKey: { name: "prKey", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "dateEpoch", type: dynamodb.AttributeType.NUMBER },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // 3) Lambdas (NodejsFunction bundles TS with esbuild)
    const commonEnv = {
      TABLE_NAME: table.tableName,
      GSI_NAME: "UserUpdatedAtIndex",
      REGION: Aws.REGION,
    };

    const syncFn = new NodejsFunction(this, "SyncFn", {
      entry: "lambda/sync.ts",
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.seconds(20),
      bundling: {
        externalModules: [], // bundle everything including zod
        minify: true,
        target: "node20",
      },
      environment: commonEnv,
    });

    const exportFn = new NodejsFunction(this, "ExportFn", {
      entry: "lambda/export.ts",
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: Duration.seconds(30),
      bundling: {
        externalModules: [],
        minify: true,
        target: "node20",
      },
      environment: commonEnv,
    });

    table.grantReadWriteData(syncFn);
    table.grantReadData(exportFn);

    // 4) HTTP API + JWT authorizer
    const api = new apigwv2.HttpApi(this, "PBApi", {
      corsPreflight: {
        allowCredentials: false,
        allowHeaders: ["authorization", "content-type"],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowOrigins: [
          "http://localhost:19006", // Expo Web default
          "http://127.0.0.1:19006",
          // 'https://your-web-app-domain.com', // add your prod web origin(s) here
        ],
      },
    });

    const issuer = `https://cognito-idp.${Aws.REGION}.amazonaws.com/${userPool.userPoolId}`;
    const jwtAuth = new authorizers.HttpJwtAuthorizer("PBJwt", issuer, {
      jwtAudience: [userPoolClient.userPoolClientId],
    });

    api.addRoutes({
      path: "/sync",
      methods: [apigwv2.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration("SyncGet", syncFn),
      authorizer: jwtAuth,
    });

    api.addRoutes({
      path: "/upsert",
      methods: [apigwv2.HttpMethod.POST],
      integration: new integrations.HttpLambdaIntegration("UpsertPost", syncFn),
      authorizer: jwtAuth,
    });

    api.addRoutes({
      path: "/export",
      methods: [apigwv2.HttpMethod.GET],
      integration: new integrations.HttpLambdaIntegration(
        "ExportGet",
        exportFn
      ),
      authorizer: jwtAuth,
    });

    // 5) Outputs
    this.exportValue(api.apiEndpoint, { name: "PBApiUrl" });
    this.exportValue(userPool.userPoolId, { name: "PBUserPoolId" });
    this.exportValue(userPoolClient.userPoolClientId, {
      name: "PBUserPoolClientId",
    });
  }
}
