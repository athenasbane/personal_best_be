import { APIGatewayProxyEventV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  QueryCommand,
  PutCommand,
  GetCommand,
} from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import crypto from "crypto";

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.TABLE_NAME!;
const GSI = process.env.GSI_NAME!;

// ====== Schemas based on your interfaces ======
const ExerciseSchema = z.object({
  id: z.string(),
  name: z.string(),
  sets: z.number().int(),
  targetReps: z.number().int(),
  videoUrl: z.string().nullable().optional(),
});

const RoutineSchema = z.object({
  id: z.string(),
  name: z.string(),
  exercises: z.array(ExerciseSchema),
});

const WorkoutSetSchema = z.object({
  setNumber: z.number().int(),
  weight: z.number(),
  reps: z.number().int(),
  completed: z.boolean(),
});

const WorkoutExerciseSchema = z.object({
  exerciseId: z.string(),
  exerciseName: z.string(),
  targetSets: z.number().int(),
  targetReps: z.number().int(),
  sets: z.array(WorkoutSetSchema),
  videoUrl: z.string().nullable().optional(),
  createdAt: z.string(), // ISO
});

const WorkoutSessionSchema = z.object({
  id: z.string(),
  routineId: z.string(),
  routineName: z.string(),
  exercises: z.array(WorkoutExerciseSchema),
  startTime: z.string(), // ISO
  endTime: z.string().optional(),
  completed: z.boolean(),
});

const PersonalRecordSchema = z.object({
  exerciseName: z.string(),
  weight: z.number(),
  reps: z.number().int(),
  date: z.string(), // ISO
  workoutId: z.string(),
});

type EntityType = "exercise" | "routine" | "workout" | "pr";
const Schemas: Record<EntityType, z.ZodTypeAny> = {
  exercise: ExerciseSchema,
  routine: RoutineSchema,
  workout: WorkoutSessionSchema,
  pr: PersonalRecordSchema,
};

// ====== Helpers ======
function getUserId(event: APIGatewayProxyEventV2) {
  const sub = (event.requestContext as any)?.authorizer?.jwt?.claims?.sub;
  if (!sub) throw new Error("Missing user sub");
  return sub as string;
}

function parseIsoOrNow(v?: string) {
  const t = v ? Date.parse(v) : Date.now();
  return Number.isFinite(t)
    ? Math.floor(t / 1000)
    : Math.floor(Date.now() / 1000);
}

// deterministic id for PRs (exerciseName + date + workoutId)
function computePrId(pr: z.infer<typeof PersonalRecordSchema>) {
  const raw = `${pr.exerciseName}|${pr.date}|${pr.workoutId}`;
  return crypto.createHash("sha1").update(raw).digest("base64url");
}

function buildItemEnvelope(
  userId: string,
  type: EntityType,
  data: any,
  updatedAt: number,
  nextVersion: number
) {
  switch (type) {
    case "exercise": {
      const sk = `exercise#${data.id}`;
      return {
        userId,
        sk,
        entityType: type,
        entityId: data.id,
        updatedAt,
        deleted: false,
        version: nextVersion,
        data,
      };
    }
    case "routine": {
      const sk = `routine#${data.id}`;
      return {
        userId,
        sk,
        entityType: type,
        entityId: data.id,
        updatedAt,
        deleted: false,
        version: nextVersion,
        data,
      };
    }
    case "workout": {
      const startEpoch = parseIsoOrNow(data.startTime);
      const d = new Date(startEpoch * 1000);
      const yyyymm = d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1);
      const sk = `workout#${data.id}`;
      return {
        userId,
        sk,
        entityType: type,
        entityId: data.id,
        updatedAt,
        deleted: false,
        version: nextVersion,
        data,
        startEpoch,
        ym: yyyymm,
        etypeUser: `workout#${userId}`,
      };
    }
    case "pr": {
      const dateEpoch = parseIsoOrNow(data.date);
      const prId = data.id ?? computePrId(data);
      const sk = `pr#${prId}`;
      return {
        userId,
        sk,
        entityType: type,
        entityId: prId,
        updatedAt,
        deleted: false,
        version: nextVersion,
        data: { ...data, id: prId }, // echo id back
        dateEpoch,
        prKey: `pr#${userId}#${data.exerciseName}`,
      };
    }
  }
}

function deleteKey(type: EntityType, entityId: string): string {
  if (type === "exercise") return `exercise#${entityId}`;
  if (type === "routine") return `routine#${entityId}`;
  if (type === "workout") return `workout#${entityId}`;
  if (type === "pr") return `pr#${entityId}`; // for PR deletes, send the computed id
  throw new Error(`Unknown entityType ${type}`);
}

async function fetchItem(userId: string, sk: string) {
  const res = await client.send(
    new GetCommand({ TableName: TABLE, Key: { userId, sk } })
  );
  return res.Item ?? null;
}

// ====== Lambda handler (both GET /sync and POST /upsert) ======
export const handler = async (event: APIGatewayProxyEventV2) => {
  try {
    const method = event.requestContext.http.method;
    if (method === "GET") return await handleSyncGet(event);
    if (method === "POST") return await handleUpsertPost(event);
    return { statusCode: 405, body: "Method Not Allowed" };
  } catch (e: any) {
    console.error(e);
    return {
      statusCode: 500,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: e.message ?? "Internal error" }),
    };
  }
};

// GET /sync?since=<unix>&limit=...
async function handleSyncGet(event: APIGatewayProxyEventV2) {
  const userId = getUserId(event);
  const qs = event.queryStringParameters || {};
  const since = Number(qs.since ?? 0);
  const limit = Math.min(Number(qs.limit ?? 500), 1000);

  const items: any[] = [];
  let lastKey: any | undefined;
  do {
    const out = await client.send(
      new QueryCommand({
        TableName: TABLE,
        IndexName: GSI,
        KeyConditionExpression: "userId = :u AND updatedAt > :s",
        ExpressionAttributeValues: { ":u": userId, ":s": since },
        ExclusiveStartKey: lastKey,
        Limit: limit,
        ScanIndexForward: true,
      })
    );
    items.push(...(out.Items ?? []));
    lastKey = out.LastEvaluatedKey;
  } while (lastKey && items.length < limit);

  const nextCursor = items.length ? items[items.length - 1].updatedAt : since;

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items, nextCursor }),
  };
}

// POST /upsert  { changes: Change[] }
async function handleUpsertPost(event: APIGatewayProxyEventV2) {
  const userId = getUserId(event);
  if (!event.body) return { statusCode: 400, body: "Missing body" };
  const payload = JSON.parse(event.body) as { changes: any[] };
  if (!Array.isArray(payload.changes))
    return { statusCode: 400, body: "Invalid changes" };

  const now = Math.floor(Date.now() / 1000);
  const conflicts: any[] = [];

  for (const ch of payload.changes) {
    const type = ch.entityType as EntityType;
    if (!["exercise", "routine", "workout", "pr"].includes(type))
      return { statusCode: 400, body: `Unknown entityType: ${type}` };

    const updatedAt = ch.updatedAt ?? now;

    if (ch.type === "delete") {
      const sk = deleteKey(type, ch.entityId);
      try {
        await client.send(
          new PutCommand({
            TableName: TABLE,
            Item: {
              userId,
              sk,
              entityType: type,
              entityId: ch.entityId,
              updatedAt,
              deleted: true,
              version: (ch.version ?? 0) + 1,
            },
            ConditionExpression:
              "attribute_not_exists(version) OR version = :v",
            ExpressionAttributeValues: { ":v": ch.version ?? 0 },
          })
        );
      } catch (e: any) {
        const server = await fetchItem(userId, sk);
        conflicts.push({ entityId: ch.entityId, server, client: ch });
      }
      continue;
    }

    if (ch.type === "upsert") {
      // validate
      const schema = Schemas[type];
      const parsed = schema.parse(ch.data);

      // enforce id presence except PR (we compute)
      if (type !== "pr" && (!parsed.id || typeof parsed.id !== "string")) {
        return { statusCode: 400, body: `Missing id for ${type}` };
      }

      const nextVersion = (ch.version ?? 0) + 1;
      const putItem = buildItemEnvelope(
        userId,
        type,
        parsed,
        updatedAt,
        nextVersion
      );

      try {
        await client.send(
          new PutCommand({
            TableName: TABLE,
            Item: putItem,
            ConditionExpression:
              "attribute_not_exists(version) OR version = :v",
            ExpressionAttributeValues: { ":v": ch.version ?? 0 },
          })
        );
      } catch (e: any) {
        const server = await fetchItem(userId, (putItem as any).sk);
        conflicts.push({
          entityId: (putItem as any).entityId,
          server,
          client: ch,
        });
      }
      continue;
    }

    return { statusCode: 400, body: `Unknown change type: ${ch.type}` };
  }

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ok: true, conflicts }),
  };
}
