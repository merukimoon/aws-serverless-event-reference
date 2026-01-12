import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

type Env = Readonly<{
  IDEMPOTENCY_TABLE?: string;
  WORKER_IDEMPOTENCY_LEASE_SECONDS?: string;
  WORKER_IN_PROGRESS_STALE_SECONDS?: string;
  IS_LOCAL?: string;
  AWS_SAM_LOCAL?: string;
}>;

type IdempotencyStatus =
  | "IN_PROGRESS"
  | "SUCCEEDED"
  | "FAILED_TRANSIENT"
  | "PERMANENT_FAILURE";

export type DeliveryIdempotencyAcquireResult =
  | { kind: "acquired"; previousStartedAt?: number }
  | { kind: "duplicate" }
  | { kind: "permanent_failure" }
  | { kind: "in_progress"; startedAt?: number };

export type DeliveryIdempotencyKey = Readonly<{
  pk: string; // e.g. worker#<messageId>#email
  messageId: string;
  correlationId: string;
  target: string;
}>;

export interface DeliveryIdempotencyStore {
  acquire(key: DeliveryIdempotencyKey, ttlSeconds: number): Promise<DeliveryIdempotencyAcquireResult>;
  markSuccess(pk: string, ttlSeconds: number): Promise<void>;
  markPermanentFailure(pk: string, ttlSeconds: number): Promise<void>;
  markTransientFailure(pk: string, ttlSeconds: number, err: unknown): Promise<void>;
}

const nowIso = () => new Date().toISOString();
const nowEpochSeconds = () => Math.floor(Date.now() / 1000);

const isLocalMode = (env: Env): boolean => {
  const v = (env.IS_LOCAL ?? "").toLowerCase();
  return v === "1" || v === "true" || !!env.AWS_SAM_LOCAL;
};

type IdempotencyItem = Readonly<{
  pk: string;
  status: IdempotencyStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: number; // epoch ms; present for IN_PROGRESS leases
  ttl: number;
  messageId: string;
  correlationId: string;
  target: string;
  errorName?: string;
  errorMessage?: string;
}>;

const asErrorFields = (err: unknown): Pick<IdempotencyItem, "errorName" | "errorMessage"> => {
  if (err instanceof Error) return { errorName: err.name, errorMessage: err.message };
  return { errorName: "Error", errorMessage: String(err) };
};

class InMemoryIdempotencyStore implements DeliveryIdempotencyStore {
  private readonly leaseMs: number;
  private readonly nowMs: () => number;
  private readonly items = new Map<string, IdempotencyItem>();

  constructor(opts: Readonly<{ leaseMs: number; nowMs: () => number }>) {
    this.leaseMs = opts.leaseMs;
    this.nowMs = opts.nowMs;
  }

  private gc(): void {
    const now = nowEpochSeconds();
    for (const [k, v] of this.items.entries()) {
      if (v.ttl <= now) this.items.delete(k);
    }
  }

  async acquire(
    key: DeliveryIdempotencyKey,
    ttlSeconds: number
  ): Promise<DeliveryIdempotencyAcquireResult> {
    this.gc();
    const existing = this.items.get(key.pk);
    const ttl = nowEpochSeconds() + ttlSeconds;
    const startedAt = this.nowMs();
    const base = {
      pk: key.pk,
      ttl,
      messageId: key.messageId,
      correlationId: key.correlationId,
      target: key.target,
    } as const;

    if (!existing) {
      this.items.set(key.pk, {
        ...base,
        status: "IN_PROGRESS",
        createdAt: nowIso(),
        updatedAt: nowIso(),
        startedAt,
      });
      return { kind: "acquired" };
    }

    if (existing.status === "SUCCEEDED") {
      return { kind: "duplicate" };
    }
    if (existing.status === "PERMANENT_FAILURE") {
      return { kind: "permanent_failure" };
    }

    if (existing.status === "FAILED_TRANSIENT") {
      this.items.set(key.pk, {
        ...existing,
        ...base,
        status: "IN_PROGRESS",
        updatedAt: nowIso(),
        startedAt,
      });
      return { kind: "acquired" };
    }

    const prevStartedAt = typeof existing.startedAt === "number" ? existing.startedAt : undefined;
    if (typeof prevStartedAt === "number" && startedAt - prevStartedAt < this.leaseMs) {
      return { kind: "in_progress", startedAt: prevStartedAt };
    }

    this.items.set(key.pk, {
      ...existing,
      ...base,
      status: "IN_PROGRESS",
      updatedAt: nowIso(),
      startedAt,
    });
    return { kind: "acquired", previousStartedAt: prevStartedAt };
  }

  async markSuccess(pk: string, ttlSeconds: number): Promise<void> {
    this.gc();
    const existing = this.items.get(pk);
    if (!existing) return;
    this.items.set(pk, {
      ...existing,
      status: "SUCCEEDED",
      updatedAt: nowIso(),
      ttl: nowEpochSeconds() + ttlSeconds,
    });
  }

  async markPermanentFailure(pk: string, ttlSeconds: number): Promise<void> {
    this.gc();
    const existing = this.items.get(pk);
    if (!existing) return;
    this.items.set(pk, {
      ...existing,
      status: "PERMANENT_FAILURE",
      updatedAt: nowIso(),
      ttl: nowEpochSeconds() + ttlSeconds,
    });
  }

  async markTransientFailure(pk: string, ttlSeconds: number, err: unknown): Promise<void> {
    this.gc();
    const existing = this.items.get(pk);
    if (!existing) return;
    this.items.set(pk, {
      ...existing,
      status: "FAILED_TRANSIENT",
      updatedAt: nowIso(),
      ttl: nowEpochSeconds() + ttlSeconds,
      ...asErrorFields(err),
    });
  }
}

class DynamoDbIdempotencyStore implements DeliveryIdempotencyStore {
  private readonly tableName: string;
  private readonly ddb: DynamoDBDocumentClient;
  private readonly leaseSeconds: number;

  constructor(tableName: string, leaseSeconds: number) {
    this.tableName = tableName;
    this.leaseSeconds = leaseSeconds;
    const client = new DynamoDBClient({});
    this.ddb = DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  async acquire(
    key: DeliveryIdempotencyKey,
    ttlSeconds: number
  ): Promise<DeliveryIdempotencyAcquireResult> {
    const ts = nowIso();
    const ttl = nowEpochSeconds() + ttlSeconds;
    const startedAt = Date.now();

    try {
      await this.ddb.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: key.pk,
            status: "IN_PROGRESS",
            createdAt: ts,
            updatedAt: ts,
            startedAt,
            ttl,
            messageId: key.messageId,
            correlationId: key.correlationId,
            target: key.target,
          } satisfies IdempotencyItem,
          ConditionExpression: "attribute_not_exists(pk)",
        })
      );
      return { kind: "acquired" };
    } catch (err: any) {
      if ((err?.name || "") !== "ConditionalCheckFailedException") throw err;
    }

    const existing = await this.ddb.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: key.pk },
        ConsistentRead: true,
      })
    );
    const item = existing.Item as Partial<IdempotencyItem> | undefined;
    const status = (item?.status as IdempotencyStatus | undefined) ?? "IN_PROGRESS";

    if (status === "SUCCEEDED") {
      return { kind: "duplicate" };
    }
    if (status === "PERMANENT_FAILURE") {
      return { kind: "permanent_failure" };
    }

    if (status === "FAILED_TRANSIENT") {
      try {
        await this.ddb.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { pk: key.pk },
            UpdateExpression:
              "SET #s = :inProgress, updatedAt = :ts, startedAt = :startedAt, ttl = :ttl REMOVE errorName, errorMessage",
            ConditionExpression: "#s = :failedTransient",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
              ":inProgress": "IN_PROGRESS",
              ":failedTransient": "FAILED_TRANSIENT",
              ":ts": ts,
              ":startedAt": startedAt,
              ":ttl": ttl,
            },
          })
        );
        return { kind: "acquired" };
      } catch (err: any) {
        if ((err?.name || "") !== "ConditionalCheckFailedException") throw err;
      }
    }

    if (status === "IN_PROGRESS") {
      const prevStartedAt = typeof item?.startedAt === "number" ? item.startedAt : undefined;
      const staleBefore = startedAt - this.leaseSeconds * 1000;

      if (typeof prevStartedAt === "number" && startedAt - prevStartedAt < this.leaseSeconds * 1000) {
        return { kind: "in_progress", startedAt: prevStartedAt };
      }

      try {
        const updated = await this.ddb.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { pk: key.pk },
            UpdateExpression: "SET startedAt = :startedAt, updatedAt = :ts, ttl = :ttl",
            ConditionExpression: "#s = :inProgress AND (attribute_not_exists(startedAt) OR startedAt <= :staleBefore)",
            ExpressionAttributeNames: { "#s": "status" },
            ExpressionAttributeValues: {
              ":inProgress": "IN_PROGRESS",
              ":startedAt": startedAt,
              ":ts": ts,
              ":ttl": ttl,
              ":staleBefore": staleBefore,
            },
            ReturnValues: "ALL_OLD",
          })
        );
        const previous = (updated as any)?.Attributes?.startedAt;
        return { kind: "acquired", previousStartedAt: typeof previous === "number" ? previous : prevStartedAt };
      } catch (err: any) {
        if ((err?.name || "") !== "ConditionalCheckFailedException") throw err;
      }
    }

    return { kind: "in_progress" };
  }

  async markSuccess(pk: string, ttlSeconds: number): Promise<void> {
    const ts = nowIso();
    const ttl = nowEpochSeconds() + ttlSeconds;
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression:
            "SET #s = :succeeded, updatedAt = :ts, ttl = :ttl REMOVE errorName, errorMessage",
          ConditionExpression: "attribute_exists(pk) AND #s = :inProgress",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":succeeded": "SUCCEEDED",
            ":inProgress": "IN_PROGRESS",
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

  async markPermanentFailure(pk: string, ttlSeconds: number): Promise<void> {
    const ts = nowIso();
    const ttl = nowEpochSeconds() + ttlSeconds;
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression: "SET #s = :permanent, updatedAt = :ts, ttl = :ttl",
          ConditionExpression: "attribute_exists(pk) AND #s = :inProgress",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":permanent": "PERMANENT_FAILURE",
            ":inProgress": "IN_PROGRESS",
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

  async markTransientFailure(pk: string, ttlSeconds: number, err: unknown): Promise<void> {
    const ts = nowIso();
    const ttl = nowEpochSeconds() + ttlSeconds;
    const { errorName, errorMessage } = asErrorFields(err);
    try {
      await this.ddb.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk },
          UpdateExpression:
            "SET #s = :failed, updatedAt = :ts, ttl = :ttl, errorName = :en, errorMessage = :em",
          ConditionExpression: "attribute_exists(pk) AND #s = :inProgress",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: {
            ":failed": "FAILED_TRANSIENT",
            ":inProgress": "IN_PROGRESS",
            ":ts": ts,
            ":ttl": ttl,
            ":en": errorName,
            ":em": errorMessage,
          },
        })
      );
    } catch (err: any) {
      if ((err?.name || "") === "ConditionalCheckFailedException") return;
      throw err;
    }
  }
}

const envInt = (env: Env, key: keyof Env, fallback: number): number => {
  const raw = String(env[key] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
};

const getGlobalStore = (leaseSeconds: number): InMemoryIdempotencyStore => {
  (globalThis as any).__serverlessContactWorkerIdempotencyStores ??= new Map<string, InMemoryIdempotencyStore>();
  const stores = (globalThis as any).__serverlessContactWorkerIdempotencyStores as Map<
    string,
    InMemoryIdempotencyStore
  >;

  const key = String(leaseSeconds);
  const existing = stores.get(key);
  if (existing) return existing;
  const store = new InMemoryIdempotencyStore({ leaseMs: leaseSeconds * 1000, nowMs: () => Date.now() });
  stores.set(key, store);
  return store;
};

export const createDeliveryIdempotencyStore = (env: Env): DeliveryIdempotencyStore => {
  const leaseSeconds =
    envInt(env, "WORKER_IDEMPOTENCY_LEASE_SECONDS", 0) ||
    envInt(env, "WORKER_IN_PROGRESS_STALE_SECONDS", 300);

  if (isLocalMode(env)) return getGlobalStore(leaseSeconds);
  const tableName = (env.IDEMPOTENCY_TABLE ?? "").trim();
  if (!tableName) return getGlobalStore(leaseSeconds);
  return new DynamoDbIdempotencyStore(tableName, leaseSeconds);
};

export const createInMemoryDeliveryIdempotencyStoreForTests = (
  opts: Readonly<{ leaseSeconds: number; nowMs: () => number }>
): Readonly<{
  store: DeliveryIdempotencyStore;
  seedInProgress: (pk: string, item: Readonly<{ messageId: string; correlationId: string; target: string; startedAt: number }>) => void;
  seedSucceeded: (pk: string, item: Readonly<{ messageId: string; correlationId: string; target: string }>) => void;
  seedPermanentFailure: (pk: string, item: Readonly<{ messageId: string; correlationId: string; target: string }>) => void;
}> => {
  const inner = new InMemoryIdempotencyStore({ leaseMs: opts.leaseSeconds * 1000, nowMs: opts.nowMs });
  const seedBase = (pk: string, item: Readonly<{ messageId: string; correlationId: string; target: string }>) => ({
    pk,
    messageId: item.messageId,
    correlationId: item.correlationId,
    target: item.target,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ttl: nowEpochSeconds() + 3600,
  });

  return {
    store: inner,
    seedInProgress: (pk, item) => {
      (inner as any).items.set(pk, {
        ...seedBase(pk, item),
        status: "IN_PROGRESS",
        startedAt: item.startedAt,
      });
    },
    seedSucceeded: (pk, item) => {
      (inner as any).items.set(pk, { ...seedBase(pk, item), status: "SUCCEEDED" });
    },
    seedPermanentFailure: (pk, item) => {
      (inner as any).items.set(pk, { ...seedBase(pk, item), status: "PERMANENT_FAILURE" });
    },
  };
};
