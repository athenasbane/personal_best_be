# Personal Best – Serverless Offline-First Sync API (AWS)

This repo contains a complete, production-ready backend for the **Personal Best** React Native app. It gives you:

- A **serverless** REST API (no servers to manage)
- **User authentication** with secure tokens
- **Offline-first sync** (queue changes offline, push/pull when online)
- A **single command deploy** using Infrastructure-as-Code (AWS CDK)
- A minimal **client integration** for React Native

This README assumes you’re a developer but **new to AWS, serverless, IaC (Infrastructure as Code), and auth**. You’ll learn just enough to get this running confidently.

---

## Table of Contents

- [What you’re building (high level)](#what-youre-building-high-level)
- [Core concepts in 90 seconds](#core-concepts-in-90-seconds)
- [Architecture at a glance](#architecture-at-a-glance)
- [Data model & sync protocol](#data-model--sync-protocol)
- [Project layout](#project-layout)
- [Prerequisites](#prerequisites)
- [Setup & Deploy (Happy Path)](#setup--deploy-happy-path)
- [Testing the API](#testing-the-api)
- [Using it from React Native](#using-it-from-react-native)
- [Costs (rough)](#costs-rough)
- [Security model](#security-model)
- [Operations: update, destroy, reset](#operations-update-destroy-reset)
- [Common errors & fixes](#common-errors--fixes)
- [How to extend](#how-to-extend)
- [Glossary](#glossary)

---

## What you’re building (high level)

An **offline-first sync service** where each user signs in, the app queues local changes while offline, and when online:

- **POST `/upsert`** pushes local changes (create/update/delete)
- **GET `/sync?since=…`** pulls server changes since the last cursor
- **GET `/export`** returns all data for a user (for new phones/reinstalls)

All of this runs on **AWS** with no servers to patch. You only pay for what you use.

---

## Core concepts in 90 seconds

- **Serverless**: You deploy functions, not servers. AWS runs them on demand.
- **Auth (Cognito)**: Users sign in. You get a **JWT** (a signed token). The app sends `Authorization: Bearer <token>` to your API. No cookies.
- **API Gateway**: Front door for HTTP requests. Verifies the JWT.
- **Lambda**: Your code runs here (Node.js). It reads/writes the database.
- **DynamoDB**: NoSQL database. We store each user’s items + a timestamp for delta sync.
- **CDK**: “Infrastructure as Code”. A small TypeScript app that declares all your AWS resources. `cdk deploy` creates/updates them.

---

## Architecture at a glance

```
[ React Native App ]
      |  Authorization: Bearer <JWT>
      v
+----------------------+         +------------------+
|  API Gateway (HTTP)  |<------->|  Cognito (JWT)   |
+----------+-----------+         +------------------+
           | (valid token -> invoke)
           v
     +-----+-----+        reads/writes        +---------------------+
     |  Lambda   |--------------------------->|   DynamoDB (PBData) |
     +-----+-----+                            +---------------------+
           |
           | GET /export (optional big reads)
           v
        (not required now)
```

**Delta sync** uses an index on `updatedAt` so the client asks for “changes since X”.

---

## Data model & sync protocol

### TypeScript interfaces (what your app stores)

```ts
export interface Exercise {
  id: string;
  name: string;
  sets: number;
  targetReps: number;
  videoUrl?: string | null;
}
export interface Routine {
  id: string;
  name: string;
  exercises: Exercise[];
}
export interface WorkoutSet {
  setNumber: number;
  weight: number;
  reps: number;
  completed: boolean;
}
export interface WorkoutExercise {
  exerciseId: string;
  exerciseName: string;
  targetSets: number;
  targetReps: number;
  sets: WorkoutSet[];
  videoUrl?: string | null;
  createdAt: string; // ISO
}
export interface WorkoutSession {
  id: string;
  routineId: string;
  routineName: string;
  exercises: WorkoutExercise[];
  startTime: string; // ISO
  endTime?: string;
  completed: boolean;
}
export interface PersonalRecord {
  exerciseName: string;
  weight: number;
  reps: number;
  date: string; // ISO
  workoutId: string;
}
```

### DynamoDB layout (one item per entity)

- **Partition key**: `userId` (from JWT; you never trust user input for this)
- **Sort key**: `sk` (e.g., `workout#<id>`, `exercise#<id>`, `routine#<id>`, `pr#<id>`)
- Other attributes: `updatedAt` (unix seconds), `deleted` (bool), `version` (int), `data` (your JSON), plus some **derived** fields for faster queries:

  - Workouts: `startEpoch`, `ym`, `etypeUser = "workout#<userId>"`
  - PRs: `dateEpoch`, `prKey = "pr#<userId>#<exerciseName>"`

### Indexes (GSIs)

- `UserUpdatedAtIndex (userId, updatedAt)` → **delta sync**
- `WorkoutByTime (etypeUser, startEpoch)` → workouts by date range (optional future endpoint)
- `PRByExercise (prKey, dateEpoch)` → PRs for an exercise (optional future endpoint)

### Sync protocol (simple & robust)

- Client **queues** changes locally.

- When online:

  1. **POST `/upsert`** – send an array of changes:

     ```json
     {
       "changes": [
         {
           "type": "upsert",
           "entityType": "exercise",
           "entityId": "ex-1",
           "data": {
             /* Exercise */
           },
           "version": 0
         },
         {
           "type": "delete",
           "entityType": "workout",
           "entityId": "wo-1",
           "version": 3
         }
       ]
     }
     ```

     Server uses **optimistic concurrency** (`version`) to reject stale writes and return conflicts if any.

  2. **GET `/sync?since=<unix>&limit=500`** – pull changes. Server returns `{ items:[...], nextCursor }`.
  3. Client updates its local DB and saves the new cursor.

- **Deletes** are **soft deletes** (`deleted: true`) so they propagate to every device.

---

## Project layout

```
personal-best-backend/
  bin/app.ts                         # CDK entry
  lib/personal-best-stack.ts         # CDK stack (all AWS resources)
  lambda/
    sync.ts                          # /sync and /upsert handlers
    export.ts                        # /export handler
  package.json
  tsconfig.json
  cdk.json
```

Client (example):

```
personal-best-app/
  src/auth/amplify.ts
  src/data/localStore.ts
  src/data/sync.ts
```

---

## Prerequisites

- Node.js 18+ and npm
- AWS account + credentials configured locally (`aws configure`)
- **Region**: we use `eu-west-2` (London) by default (change if needed)
- Install CDK: `npm i -g aws-cdk`

If your AWS org is strict, you may need someone to grant your IAM user permissions. See **Common errors & fixes** at the bottom.

---

## Setup & Deploy (Happy Path)

> If you already deployed, you can skim this to understand each step.

1. **Create the backend folder and install**

```bash
mkdir personal-best-backend && cd personal-best-backend
# put the files from this repo in place (bin/, lib/, lambda/, etc.)
npm install
```

2. **Bootstrap your AWS account for CDK**
   CDK stores some helper roles and an assets bucket. We recommend using a custom “qualifier” (just a short name) to avoid collisions. Example: `pbx3`.

> If security is tight: see “Restricted bootstrap” in **Common errors & fixes**.

```bash
npx cdk bootstrap \
  --qualifier pbx3 \
  aws://<YOUR_ACCOUNT_ID>/eu-west-2
```

3. **Deploy the stack**

```bash
# Option A: set once per shell
export CDK_QUALIFIER=pbx3
npx cdk deploy

# Option B: pass as flags
npx cdk deploy -c bootstrapQualifier=pbx3 -c @aws-cdk/core:bootstrapQualifier=pbx3
```

4. **Grab outputs**

```bash
aws cloudformation describe-stacks \
  --stack-name PersonalBestStack \
  --region eu-west-2 \
  --query "Stacks[0].Outputs"
```

Note:

- `PBApiUrl`
- `PBUserPoolId`
- `PBUserPoolClientId`

---

## Testing the API

### 1) Create a user

```bash
REGION=eu-west-2
CLIENT_ID=<PBUserPoolClientId>
EMAIL=you@example.com
PASS='Password123!'

aws cognito-idp sign-up \
  --region $REGION --client-id $CLIENT_ID \
  --username "$EMAIL" --password "$PASS" \
  --user-attributes Name=email,Value="$EMAIL"

# then confirm with the code you receive:
aws cognito-idp confirm-sign-up \
  --region $REGION --client-id $CLIENT_ID \
  --username "$EMAIL" --confirmation-code "<CODE_FROM_EMAIL>"
```

### 2) Get an **ID token**

```bash
ID_TOKEN="$(aws cognito-idp initiate-auth \
  --region $REGION --client-id $CLIENT_ID \
  --auth-flow USER_PASSWORD_AUTH \
  --auth-parameters USERNAME="$EMAIL",PASSWORD="$PASS" \
  --query 'AuthenticationResult.IdToken' --output text)"
```

### 3) Call the endpoints

```bash
API=<PBApiUrl>

# A) sync (empty first time)
curl -s -H "authorization: Bearer $ID_TOKEN" "$API/sync?since=0&limit=50" | jq

# B) upsert an Exercise
curl -s -X POST "$API/upsert" \
  -H "authorization: Bearer $ID_TOKEN" -H "content-type: application/json" \
  -d '{"changes":[{"type":"upsert","entityType":"exercise","entityId":"ex-1","data":{"id":"ex-1","name":"Bench Press","sets":5,"targetReps":5,"videoUrl":null}}]}' | jq

# C) sync again (now shows the item)
curl -s -H "authorization: Bearer $ID_TOKEN" "$API/sync?since=0&limit=50" | jq

# D) export all
curl -s -H "authorization: Bearer $ID_TOKEN" "$API/export" | jq '.items | length'
```

---

## Using it from React Native

Install deps:

```bash
npm i aws-amplify @react-native-async-storage/async-storage @react-native-community/netinfo
```

Minimal config:

```ts
// src/auth/amplify.ts
import { Amplify } from "aws-amplify";

export const config = {
  region: "eu-west-2",
  userPoolId: "<PBUserPoolId>",
  userPoolWebClientId: "<PBUserPoolClientId>",
  apiBase: "<PBApiUrl>",
};

Amplify.configure({
  Auth: {
    region: config.region,
    userPoolId: config.userPoolId,
    userPoolWebClientId: config.userPoolWebClientId,
  },
});
```

Queue & sync:

```ts
// src/data/localStore.ts (queue stored in AsyncStorage)
export type Change =
  | {
      type: "upsert";
      entityType: "exercise" | "routine" | "workout" | "pr";
      entityId: string;
      data: any;
      version?: number;
      updatedAt?: number;
    }
  | {
      type: "delete";
      entityType: "exercise" | "routine" | "workout" | "pr";
      entityId: string;
      version?: number;
      updatedAt?: number;
    };
```

```ts
// src/data/sync.ts (send queue, then pull deltas)
import NetInfo from "@react-native-community/netinfo";
import { Auth } from "aws-amplify";
import { config } from "../auth/amplify";
import {
  getCursor,
  setCursor,
  popAllChanges,
  pushBackChanges,
  Change,
} from "./localStore";

async function getJwt() {
  const s = await Auth.currentSession();
  return s.getIdToken().getJwtToken();
}

async function authedFetch(path: string, init?: RequestInit) {
  const token = await getJwt();
  return fetch(`${config.apiBase}${path}`, {
    ...init,
    headers: {
      ...(init?.headers || {}),
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
  });
}

export async function syncNow() {
  const changes: Change[] = await popAllChanges();
  if (changes.length) {
    const res = await authedFetch("/upsert", {
      method: "POST",
      body: JSON.stringify({ changes }),
    });
    if (!res.ok) {
      await pushBackChanges(changes);
      throw new Error("Upsert failed");
    }
    const body = await res.json();
    if (body.conflicts?.length) console.warn("conflicts", body.conflicts);
  }

  let since = await getCursor();
  while (true) {
    const res = await authedFetch(`/sync?since=${since}&limit=500`, {
      method: "GET",
    });
    if (!res.ok) throw new Error("Sync pull failed");
    const body = await res.json();
    const items: any[] = body.items ?? [];
    for (const it of items) since = Math.max(since, it.updatedAt);
    await setCursor(body.nextCursor ?? since);
    if (!items.length) break;
  }
}

let unsub: null | (() => void) = null;
export function startSyncOnConnectivity() {
  if (unsub) return;
  unsub = NetInfo.addEventListener((s) => {
    if (s.isConnected && s.isInternetReachable) syncNow().catch(console.warn);
  });
}
```

On app start:

```ts
import { signIn } from "aws-amplify/auth";
import { startSyncOnConnectivity, syncNow } from "./data/sync";

await signIn({ username: "you@example.com", password: "Password123!" });
startSyncOnConnectivity();
await syncNow();
```

---

## Costs (rough)

- Small app (<1k users): **~$2–$6 / month** total.
- At 100k MAU, typical usage: **~$500–$600 / month**, mostly Cognito + DynamoDB.

  - You can reduce costs by batching writes, syncing less often, using provisioned capacity for DynamoDB, or serving read deltas via S3/CloudFront.

---

## Security model

- **Auth**: Cognito issues a signed **JWT**. The client passes it in `Authorization: Bearer <token>`.
- **Authorization**: API Gateway verifies the JWT and extracts the `sub` claim (user ID).
- **Data isolation**: Lambdas **ignore** any `userId` sent in the body; they only use `sub` from the token.
- **Soft deletes & versioning**: Prevents data loss across devices; simple conflict handling.

**CORS**: For mobile apps, `allowOrigins: '*'` + `allowCredentials: false` is fine. For web, list exact `http(s)://…` origins; don’t include `exp://` (invalid).

---

## Operations: update, destroy, reset

- **Update code**: change files in `lambda/` or `lib/`, then `npm run build && npx cdk deploy`.
- **Destroy** (dev only): `npx cdk destroy` (this deletes your AWS resources).
- **Recreate bootstrap**: only if needed — delete the `CDKToolkit` stack and re-run `cdk bootstrap`.

---

## Common errors & fixes

**“CORS preflight: allowCredentials not supported with '\*'”**
Set `allowCredentials: false` if `allowOrigins: ['*']`.

**“Invalid origin exp://…”**
API Gateway only accepts `http://` or `https://`. Remove `exp://…` from `allowOrigins`.

**Bootstrap “bucket already exists”**
Use a different `--qualifier` (e.g. `pbx3`) **or** delete the existing `cdk-<qualifier>-assets-…` bucket.

**“/cdk-bootstrap/hnb659fds/version not found”**
You bootstrapped with a custom qualifier (e.g. `pbx3`). Tell CDK to use it:

- Env: `export CDK_QUALIFIER=pbx3`
- Or flags: `-c bootstrapQualifier=pbx3 -c @aws-cdk/core:bootstrapQualifier=pbx3`
- Or set it in `cdk.json` under `"context"`.

**IAM AccessDenied during bootstrap/deploy**
You need permissions to create IAM roles, S3 buckets, CloudFormation stacks, and tag roles/policies. Quickest path:

- Ask an admin to add an inline policy to your user that allows:

  - `cloudformation:*`, `s3:*` (for bootstrap buckets/objects)
  - `iam:*` on roles/policies (incl. **TagRole**, **GetRolePolicy**, **ListRolePolicies**, **Attach/Detach**)
  - `sts:AssumeRole` for `cdk-<qualifier>-deploy-role-…` and `lookup-role-…`

- For the CFN execution policy you pass with `--cloudformation-execution-policies`, ensure it includes:

  - IAM create/attach/tag/read, `iam:PassRole` (restricted to `lambda.amazonaws.com`, `apigateway.amazonaws.com`)
  - SSM gets: `ssm:GetParameter`, `ssm:GetParameters`

---

## How to extend

- **New entity**: add a `Schema` (zod), choose an `sk` pattern (e.g., `habit#<id>`), and extend the switch in `buildItemEnvelope` (Lambda).
- **Better conflict handling**: currently optimistic concurrency on whole item; you can do field-level merges if needed.
- **Restore via `/export`**: hydrate a fresh device (or you can set `since=0` and use `/sync`).
- **Web frontend**: restrict CORS to your domain(s), keep `allowCredentials: false` unless using cookies.
- **Analytics**: add CloudWatch metrics, or push an event to EventBridge on upsert.

---

## Glossary

- **Serverless**: You deploy code that runs on demand; the cloud provider handles servers and scaling.
- **JWT**: JSON Web Token. A signed/encoded blob. It proves who the user is.
- **Cognito**: AWS service for user sign-up/sign-in. Issues JWTs.
- **API Gateway**: Exposes HTTP endpoints and verifies JWTs.
- **Lambda**: Runs your Node.js handlers when requests arrive.
- **DynamoDB**: NoSQL DB. Scales automatically.
- **CDK**: AWS Cloud Development Kit. You declare resources in TypeScript; CDK creates them.
- **Delta sync**: Download only changes since your last cursor, not all data every time.
- **GSI**: Global Secondary Index – an alternate query path in DynamoDB.
