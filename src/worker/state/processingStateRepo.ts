import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

type Env = Readonly<{
  PROCESSING_STATE_TABLE_NAME?: string;
  PROCESSING_STATE_TTL_SECONDS?: string;
  IS_LOCAL?: string;
  AWS_SAM_LOCAL?: string;
}>;

export type ProcessingStatus = "PROCESSING" | "PROCESSED" | "FAILED";

export type StartProcessingResult = Readonly<{
  started: boolean;
  status: ProcessingStatus;
}>;

export interface ProcessingStateRepo {
  startProcessing(messageId: string): Promise<StartProcessingResult>;
  markProcessed(messageId: string): Promise<void>;
  recordFailure(messageId: string, errorCode: string): Promise<void>;
}

type ProcessingStateItem = Readonly<{
  pk: string;
  status: ProcessingStatus;
  attempts: number;
  updatedAt: string;
  ttl: number;
  lastErrorCode?: string;
}>;

const nowIso = () => new Date().toISOString();
const nowEpochSeconds = () => Math.floor(Date.now() / 1000);

const processingPk = (messageId: string): string => `msg#${messageId}`;

const isLocalMode = (env: Env): boolean => {
  const v = (env.IS_LOCAL ?? "").toLowerCase();
  return v === "1" || v === "true" || !!env.AWS_SAM_LOCAL;
};

const envInt = (env: Env, key: keyof Env, fallback: number): number => {
  const raw = String(env[key] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
};

class InMemoryProcessingStateRepo implements ProcessingStateRepo {
  private readonly ttlSeconds: number;
  private readonly items = new Map<string, ProcessingStateItem>();

  constructor(ttlSeconds: number) {
    this.ttlSeconds = ttlSeconds;
  }

  private gc(): void {
    const now = nowEpochSeconds();
    for (const [k, v] of this.items.entries()) {
      if (v.ttl <= now) this.items.delete(k);
    }
  }

  async startProcessing(messageId: string): Promise<StartProcessingResult> {
    this.gc();
    const pk = processingPk(messageId);
    const existing = this.items.get(pk);
    const ttl = nowEpochSeconds() + this.ttlSeconds;
    const updatedAt = nowIso();

    if (!existing) {
      this.items.set(pk, { pk, status: "PROCESSING", attempts: 1, updatedAt, ttl });
      return { started: true, status: "PROCESSING" };
    }

    if (existing.status === "PROCESSED") return { started: false, status: "PROCESSED" };
    if (existing.status === "PROCESSING") return { started: false, status: "PROCESSING" };

    this.items.set(pk, {
      ...existing,
      status: "PROCESSING",
      updatedAt,
      ttl,
      lastErrorCode: undefined,
    });
    return { started: true, status: "PROCESSING" };
  }

  async markProcessed(messageId: string): Promise<void> {
    this.gc();
    const pk = processingPk(messageId);
    const existing = this.items.get(pk);
    if (!existing) return;
    this.items.set(pk, {
      ...existing,
      status: "PROCESSED",
      updatedAt: nowIso(),
      ttl: nowEpochSeconds() + this.ttlSeconds,
    });
  }

  async recordFailure(messageId: string, errorCode: string): Promise<void> {
    this.gc();
    const pk = processingPk(messageId);
    const existing = this.items.get(pk);
    if (!existing) return;
    if (existing.status !== "PROCESSING") return;
    this.items.set(pk, {
      ...existing,
      status: "FAILED",
      attempts: existing.attempts + 1,
      lastErrorCode: errorCode,
      updatedAt: nowIso(),
      ttl: nowEpochSeconds() + this.ttlSeconds,
    });
  }
}

class DynamoDbProcessingStateRepo implements ProcessingStateRepo {
  private readonly tableName: string;
  private readonly ttlSeconds: number;
  private readonly ddb: DynamoDBDocumentClient;

  constructor(tableName: string, ttlSeconds: number) {
    this.tableName = tableName;
    this.ttlSeconds = ttlSeconds;
    this.ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }

  async startProcessing(messageId: string): Promise<StartProcessingResult> {
    const pk = processingPk(messageId);
    const ts = nowIso();
    const ttl = nowEpochSeconds() + this.ttlSeconds;

    try {
      await this.ddb.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk,
            status: "PROCESSING",
            attempts: 1,
            updatedAt: ts,
            ttl,
          } satisfies ProcessingStateItem,
          ConditionExpression: "attribute_not_exists(pk)",
        })
      );
      return { started: true, status: "PROCESSING" };
    } catch (err: any) {
      if ((err?.name || "") !== "ConditionalCheckFailedException") throw err;
    }

    const existing = await this.ddb.send(new GetCommand({ TableName: this.tableName, Key: { pk } }));
    const item = existing.Item as Partial<ProcessingStateItem> | undefined;
    const status = (item?.status as ProcessingStatus | undefined) ?? "PROCESSING";

    if (status === "PROCESSED") return { started: false, status: "PROCESSED" };
    if (status === "PROCESSING") return { started: false, status: "PROCESSING" };

    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression: "SET #s = :processing, updatedAt = :ts, ttl = :ttl REMOVE lastErrorCode",
          ConditionExpression: "attribute_exists(pk) AND #s = :failed",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":processing": "PROCESSING",
            ":failed": "FAILED",
            ":ts": ts,
            ":ttl": ttl,
          },
        })
      );
      return { started: true, status: "PROCESSING" };
    } catch (err: any) {
      if ((err?.name || "") !== "ConditionalCheckFailedException") throw err;
    }

    const after = await this.ddb.send(new GetCommand({ TableName: this.tableName, Key: { pk } }));
    const afterStatus = ((after.Item as any)?.status as ProcessingStatus | undefined) ?? "PROCESSING";
    return { started: false, status: afterStatus };
  }

  async markProcessed(messageId: string): Promise<void> {
    const pk = processingPk(messageId);
    const ts = nowIso();
    const ttl = nowEpochSeconds() + this.ttlSeconds;
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression: "SET #s = :processed, updatedAt = :ts, ttl = :ttl",
          ConditionExpression: "attribute_exists(pk) AND #s = :processing",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":processed": "PROCESSED",
            ":processing": "PROCESSING",
            ":ts": ts,
            ":ttl": ttl,
          },
        })
      );
    } catch (err: any) {
      if ((err?.name || "") === "ConditionalCheckFailedException") return;
      throw err;
    }
  }

  async recordFailure(messageId: string, errorCode: string): Promise<void> {
    const pk = processingPk(messageId);
    const ts = nowIso();
    const ttl = nowEpochSeconds() + this.ttlSeconds;
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression: "ADD attempts :one SET #s = :failed, lastErrorCode = :code, updatedAt = :ts, ttl = :ttl",
          ConditionExpression: "attribute_exists(pk) AND #s = :processing",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":failed": "FAILED",
            ":processing": "PROCESSING",
            ":code": errorCode,
            ":ts": ts,
            ":ttl": ttl,
          },
        })
      );
    } catch (err: any) {
      if ((err?.name || "") === "ConditionalCheckFailedException") return;
      throw err;
    }
  }
}

const getGlobalStore = (ttlSeconds: number): InMemoryProcessingStateRepo => {
  (globalThis as any).__serverlessContactWorkerProcessingStateStores ??= new Map<
    string,
    InMemoryProcessingStateRepo
  >();
  const stores = (globalThis as any).__serverlessContactWorkerProcessingStateStores as Map<
    string,
    InMemoryProcessingStateRepo
  >;

  const key = String(ttlSeconds);
  const existing = stores.get(key);
  if (existing) return existing;
  const store = new InMemoryProcessingStateRepo(ttlSeconds);
  stores.set(key, store);
  return store;
};

export const createProcessingStateRepo = (env: Env): ProcessingStateRepo => {
  const ttlSeconds = envInt(env, "PROCESSING_STATE_TTL_SECONDS", 30 * 24 * 60 * 60);
  const tableName = String(env.PROCESSING_STATE_TABLE_NAME ?? "").trim();

  if (isLocalMode(env)) return getGlobalStore(ttlSeconds);
  if (!tableName) return getGlobalStore(ttlSeconds);
  return new DynamoDbProcessingStateRepo(tableName, ttlSeconds);
};

export const createInMemoryProcessingStateRepoForTests = (
  ttlSeconds = 30 * 24 * 60 * 60
): InMemoryProcessingStateRepo => new InMemoryProcessingStateRepo(ttlSeconds);

