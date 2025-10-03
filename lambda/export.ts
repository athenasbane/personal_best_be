import { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NAME!;

function getUserId(event: APIGatewayProxyEventV2) {
  const sub = (event.requestContext as any)?.authorizer?.jwt?.claims?.sub;
  if (!sub) throw new Error("Missing user sub");
  return sub as string;
}

export const handler = async (event: APIGatewayProxyEventV2) => {
  try {
    const userId = getUserId(event);
    const limit = Math.min(
      Number(event.queryStringParameters?.limit ?? 1000),
      2000
    );
    let lastKey: any | undefined;
    const items: any[] = [];

    do {
      const out = await client.send(
        new QueryCommand({
          TableName: TABLE,
          KeyConditionExpression: "userId = :u",
          ExpressionAttributeValues: { ":u": userId },
          ExclusiveStartKey: lastKey,
          Limit: limit,
        })
      );
      items.push(...(out.Items ?? []));
      lastKey = out.LastEvaluatedKey;
    } while (lastKey);

    return {
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items }),
    };
  } catch (e: any) {
    console.error(e);
    return { statusCode: 500, body: JSON.stringify({ message: e.message }) };
  }
};
