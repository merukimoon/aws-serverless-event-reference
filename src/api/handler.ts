import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyResultV2,
} from "aws-lambda";

import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";

type Json = Record<string, unknown>;

type ContactPayload = {
  name: string;
  email: string;
  message: string;
  company?: string;
  website?: string;
};

const nowIso = () => new Date().toISOString();
const nowEpochSeconds = () => Math.floor(Date.now() / 1000);

const defaultResponseHeaders = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  // HSTS is ignored over plain HTTP (e.g., `sam local`); it is effective in AWS where HTTPS is used.
  "strict-transport-security": "max-age=31536000; includeSubDomains",
} as const;

const json = (
  statusCode: number,
  body: Json,
  headers: Record<string, string> = {}
): APIGatewayProxyResultV2 => ({
  statusCode,
  headers: { ...defaultResponseHeaders, ...headers },
  body: JSON.stringify(body),
});

const isLocalMode = () => {
  const v = (process.env.IS_LOCAL || "").toLowerCase();
  return v === "1" || v === "true" || !!process.env.AWS_SAM_LOCAL;
};

const emitMetric = (
  metricName: string,
  value = 1,
  unit: "Count" = "Count"
) => {
  // CloudWatch Embedded Metric Format (EMF). No PII or high-cardinality dimensions.
  const line: any = {
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: "serverless-contact",
          Dimensions: [["Service", "Component"]],
          Metrics: [{ Name: metricName, Unit: unit }],
        },
      ],
    },
    Service: "serverless-contact",
    Component: "api",
  };
  line[metricName] = value;
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(line));
};

const safeLog = (level: "info" | "warn" | "error", obj: Json) => {
  // PII-safe: do not log raw message or email. Log sizes and flags only.
  const line = {
    level,
    ts: nowIso(),
    service: "serverless-contact",
    ...obj,
  };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(line));
};

const getHeaderValue = (
  event: APIGatewayProxyEventV2,
  headerName: string
): string | undefined => {
  const headers = event.headers || {};
  const desired = headerName.toLowerCase();

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== desired) continue;
    if (typeof v === "string") return v;
    return undefined;
  }

  return undefined;
};

const getCorrelationId = (event: APIGatewayProxyEventV2): string => {
  return (
    getHeaderValue(event, "x-correlation-id") ||
    event.requestContext?.requestId ||
    cryptoRandomId()
  );
};

const getIdempotencyKey = (event: APIGatewayProxyEventV2): string => {
  return (
    getHeaderValue(event, "idempotency-key") ||
    getHeaderValue(event, "x-idempotency-key") ||
    ""
  );
};

const cryptoRandomId = (): string => {
  return randomUUID();
};

const sha256 = (text: string): string => {
  return createHash("sha256").update(text).digest("hex");
};

// Strict guard: keep this small and predictable. (HTTP API limits exist too, this is defense-in-depth.)
const MAX_BODY_BYTES = 64 * 1024; // 64KiB

const contactSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().min(3).max(320).email(),
  message: z.string().trim().min(1).max(5000),
  company: z.string().trim().min(1).max(200).optional(),
  website: z.string().trim().min(1).max(2000).optional(),
}).passthrough();

type FieldError = Readonly<{
  field: string;
  code: string;
  message: string;
}>;

const contentTypeIsJson = (event: APIGatewayProxyEventV2): boolean => {
  const raw = (getHeaderValue(event, "content-type") || "").trim().toLowerCase();
  if (!raw) return false;
  const mediaType = raw.split(";")[0]?.trim() || "";
  return mediaType === "application/json";
};

const bodyByteLength = (event: APIGatewayProxyEventV2): number => {
  const body = event.body || "";
  if (event.isBase64Encoded) return Buffer.from(body, "base64").byteLength;
  return Buffer.byteLength(body, "utf8");
};

const parseJsonBody = (event: APIGatewayProxyEventV2): unknown => {
  if (!event.body) return null;
  const tryParse = (text: string): unknown | null => {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };

  // Be tolerant: some local emulators can be inconsistent about `isBase64Encoded`.
  const body = event.body;
  if (event.isBase64Encoded) {
    const decoded = Buffer.from(body, "base64").toString("utf-8");
    return tryParse(decoded) ?? tryParse(body);
  }

  return tryParse(body) ?? tryParse(Buffer.from(body, "base64").toString("utf-8"));
};

const zodErrorsToFieldErrors = (err: z.ZodError): FieldError[] => {
  const out: FieldError[] = [];
  for (const issue of err.issues) {
    const field = String(issue.path?.[0] ?? "body");
    out.push({
      field,
      code: issue.code,
      message: issue.message,
    });
  }
  return out;
};

const requireEnv = (key: string): string => {
  const v = process.env[key];
  if (!v) throw new Error(`Missing env var: ${key}`);
  return v;
};

const envInt = (key: string, fallback: number): number => {
  const raw = (process.env[key] || "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
};

let docClient: DynamoDBDocumentClient | null = null;

const getDocClient = (): DynamoDBDocumentClient => {
  if (docClient) return docClient;

  const client = new DynamoDBClient({});
  docClient = DynamoDBDocumentClient.from(client, {
    marshallOptions: { removeUndefinedValues: true },
  });

  return docClient;
};

let eventBridgeClient: EventBridgeClient | null = null;

const getEventBridgeClient = (): EventBridgeClient => {
  if (eventBridgeClient) return eventBridgeClient;
  eventBridgeClient = new EventBridgeClient({});
  return eventBridgeClient;
};

export const handler = async (
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyResultV2> => {
  const correlationId = getCorrelationId(event);
  const routeKey = event.routeKey || "";
  const method = event.requestContext?.http?.method || "";
  const path = event.requestContext?.http?.path || "";

  safeLog("info", {
    msg: "request_received",
    correlationId,
    routeKey,
    method,
    path,
    localMode: isLocalMode(),
    bodyPresent: typeof event.body === "string",
    bodyLength: typeof event.body === "string" ? event.body.length : 0,
    isBase64Encoded: !!event.isBase64Encoded,
    contentType: getHeaderValue(event, "content-type"),
    bodyFirstChar:
      typeof event.body === "string" && event.body.length > 0
        ? event.body.slice(0, 1)
        : "",
  });

  try {
    if (method === "GET" && (path === "/health" || routeKey === "GET /health")) {
      return json(200, { ok: true }, { "x-correlation-id": correlationId });
    }

    if (method !== "POST" || (path !== "/contact" && routeKey !== "POST /contact")) {
      return json(
        404,
        { ok: false, error: "Not found", errorCode: "NOT_FOUND", correlationId },
        { "x-correlation-id": correlationId }
      );
    }

    if (!contentTypeIsJson(event)) {
      safeLog("warn", {
        msg: "unsupported_media_type",
        correlationId,
        routeKey,
        method,
        path,
        reason: "Content-Type must be application/json",
      });
      return json(
        415,
        {
          ok: false,
          errorCode: "UNSUPPORTED_MEDIA_TYPE",
          message: "Content-Type must be application/json",
          correlationId,
        },
        { "x-correlation-id": correlationId }
      );
    }

    if (bodyByteLength(event) > MAX_BODY_BYTES) {
      safeLog("warn", {
        msg: "payload_too_large",
        correlationId,
        routeKey,
        method,
        path,
        maxBytes: MAX_BODY_BYTES,
      });
      return json(
        413,
        {
          ok: false,
          errorCode: "PAYLOAD_TOO_LARGE",
          message: "Request body too large",
          correlationId,
        },
        { "x-correlation-id": correlationId }
      );
    }

    const parsed = parseJsonBody(event);
    const validated = contactSchema.safeParse(parsed);
    if (!validated.success) {
      const errors = zodErrorsToFieldErrors(validated.error);
      safeLog("warn", {
        msg: "validation_failed",
        correlationId,
        errorCount: errors.length,
        bodyPresent: typeof event.body === "string",
        bodyLength: typeof event.body === "string" ? event.body.length : 0,
        isBase64Encoded: !!event.isBase64Encoded,
        contentType: getHeaderValue(event, "content-type"),
        bodyFirstChar:
          typeof event.body === "string" && event.body.length > 0
            ? event.body.slice(0, 1)
            : "",
      });
      return json(
        400,
        {
          ok: false,
          errorCode: "INVALID_PAYLOAD",
          message: "Invalid payload",
          errors,
          correlationId,
        },
        { "x-correlation-id": correlationId }
      );
    }

    const payload = validated.data as ContactPayload;

    const idemKeyRaw = getIdempotencyKey(event).trim();
    // If header missing, fall back to deterministic key from email+message hash.
    // This keeps idempotency even if client forgot the header.
    const fallbackKey = sha256(`${payload.email}|${payload.message}`);
    const idempotencyKey = idemKeyRaw || fallbackKey;
    const idempotencyKeyHash = sha256(idempotencyKey);
    const idempotencyKeyPublic = idempotencyKeyHash;

    const receivedAt = nowIso();

    const idempotencyTtlSeconds = envInt("IDEMPOTENCY_TTL_SECONDS", 900);
    const messageTtlSeconds = envInt("MESSAGE_TTL_SECONDS", 7 * 24 * 60 * 60);

    const now = nowEpochSeconds();
    const idempotencyTtl = now + idempotencyTtlSeconds;
    const messageTtl = now + messageTtlSeconds;

    const messageId = cryptoRandomId();

    const local = isLocalMode();
    if (local) {
      if (idempotencyTtl <= now || messageTtl <= now) {
        return json(
          500,
          {
            ok: false,
            error: "Invalid TTL configuration",
            errorCode: "INVALID_CONFIGURATION",
            correlationId,
          },
          { "x-correlation-id": correlationId }
        );
      }

      (globalThis as any).__serverlessContactLocalState ??= {
        idempotency: new Map<string, { ttl: number; messageId: string }>(),
        messages: new Map<string, { ttl: number }>(),
      };

      const state = (globalThis as any).__serverlessContactLocalState as {
        idempotency: Map<string, { ttl: number; messageId: string }>;
        messages: Map<string, { ttl: number }>;
      };

      for (const [k, v] of state.idempotency.entries()) {
        if (v.ttl <= now) state.idempotency.delete(k);
      }
      for (const [k, v] of state.messages.entries()) {
        if (v.ttl <= now) state.messages.delete(k);
      }

      const existing = state.idempotency.get(idempotencyKey);
      if (existing) {
        safeLog("info", {
          msg: "idempotency_duplicate_local",
          correlationId,
          idempotencyKeyHash: sha256(idempotencyKey).slice(0, 12),
        });

        safeLog("info", {
          msg: "event_publish_skipped_local",
          correlationId,
          messageId: existing.messageId,
        });

        emitMetric("contact.duplicate", 1);
        return json(
          202,
          {
            accepted: true,
            correlationId,
            idempotencyKey: idempotencyKeyPublic,
            duplicate: true,
            messageId: existing.messageId,
            mode: "local",
          },
          { "x-correlation-id": correlationId }
        );
      }

      state.idempotency.set(idempotencyKey, { ttl: idempotencyTtl, messageId });
      state.messages.set(messageId, { ttl: messageTtl });

      safeLog("info", {
        msg: "contact_persisted_local",
        correlationId,
        idempotencyKeyPresent: !!idemKeyRaw,
        payloadSize: payload.message.length,
      });

      safeLog("info", {
        msg: "event_publish_skipped_local",
        correlationId,
        messageId,
      });

      emitMetric("contact.accepted", 1);
      return json(
        202,
        {
          accepted: true,
          correlationId,
          idempotencyKey: idempotencyKeyPublic,
          messageId,
          mode: "local",
        },
        { "x-correlation-id": correlationId }
      );
    }

    const CONTACT_TABLE = requireEnv("CONTACT_MESSAGES_TABLE");
    const IDEM_TABLE = requireEnv("IDEMPOTENCY_TABLE");

    const ddb = getDocClient();

    // 1) Idempotency gate: only first request wins.
    //    If duplicate, we return 202 without writing message again.
    try {
      await ddb.send(
        new PutCommand({
          TableName: IDEM_TABLE,
          Item: {
            pk: idempotencyKey,
            createdAt: receivedAt,
            ttl: idempotencyTtl,
            correlationId,
            messageId,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        })
      );
    } catch (err: any) {
      const name = err?.name || "";
      if (name === "ConditionalCheckFailedException") {
        let originalMessageId: string | undefined;
        try {
          const existing = await ddb.send(
            new GetCommand({
              TableName: IDEM_TABLE,
              Key: { pk: idempotencyKey },
              ConsistentRead: true,
            })
          );
          const messageId = (existing as any)?.Item?.messageId;
          if (typeof messageId === "string" && messageId.trim().length > 0) {
            originalMessageId = messageId;
          } else {
            safeLog("warn", {
              msg: "idempotency_duplicate_missing_message_id",
              correlationId,
              idempotencyKeyHash: sha256(idempotencyKey).slice(0, 12),
            });
          }
        } catch (getErr: any) {
          safeLog("warn", {
            msg: "idempotency_duplicate_read_failed",
            correlationId,
            idempotencyKeyHash: sha256(idempotencyKey).slice(0, 12),
            errorName: getErr?.name || "Error",
            errorMessage: String(getErr?.message || getErr),
          });
        }

        safeLog("info", {
          msg: "idempotency_duplicate",
          correlationId,
          idempotencyKeyHash: sha256(idempotencyKey).slice(0, 12),
        });

        emitMetric("contact.duplicate", 1);
        return json(
          202,
          {
            accepted: true,
            correlationId,
            idempotencyKey: idempotencyKeyPublic,
            duplicate: true,
            ...(originalMessageId ? { messageId: originalMessageId } : {}),
          },
          { "x-correlation-id": correlationId }
        );
      }

      safeLog("error", {
        msg: "idempotency_write_failed",
        correlationId,
        errorName: name,
        errorMessage: String(err?.message || err),
      });

      return json(
        500,
        {
          ok: false,
          error: "Internal error",
          errorCode: "INTERNAL_ERROR",
          correlationId,
        },
        { "x-correlation-id": correlationId }
      );
    }

    // 2) Persist message
    await ddb.send(
      new PutCommand({
        TableName: CONTACT_TABLE,
        Item: {
          pk: messageId,
          createdAt: receivedAt,
          ttl: messageTtl,
          correlationId,
          idempotencyKey,
          // Store PII in table is ok for a contact form, but keep logs PII-safe.
          name: payload.name,
          email: payload.email,
          message: payload.message,
          company: payload.company,
          website: payload.website,
          status: "RECEIVED",
        },
      })
    );

    const EVENT_BUS_NAME = (process.env.EVENT_BUS_NAME || "default").trim() || "default";
    let eventPublishFailed = false;

    try {
      const eb = getEventBridgeClient();
      await eb.send(
        new PutEventsCommand({
          Entries: [
            {
              EventBusName: EVENT_BUS_NAME,
              Source: "serverless-contact",
              DetailType: "ContactSubmitted",
              Time: new Date(receivedAt),
              Detail: JSON.stringify({
                messageId,
                correlationId,
                receivedAt,
                idempotencyKeyHash,
              }),
            },
          ],
        })
      );

      safeLog("info", {
        msg: "event_published",
        correlationId,
        messageId,
        eventBusName: EVENT_BUS_NAME,
        detailType: "ContactSubmitted",
      });
      emitMetric("eventbridge.publish.success", 1);
    } catch (err: any) {
      eventPublishFailed = true;
      safeLog("error", {
        msg: "event_publish_failed",
        correlationId,
        messageId,
        eventBusName: EVENT_BUS_NAME,
        detailType: "ContactSubmitted",
        idempotencyKeyHash: idempotencyKeyHash.slice(0, 12),
        errorName: err?.name || "Error",
        errorMessage: String(err?.message || err),
      });
      emitMetric("eventbridge.publish.failed", 1);
    }

    safeLog("info", {
      msg: "contact_persisted",
      correlationId,
      messageId,
      idempotencyKeyPresent: !!idemKeyRaw,
      payloadSize: payload.message.length,
      eventPublishFailed,
    });

    emitMetric("contact.accepted", 1);
    return json(
      202,
      {
        accepted: true,
        correlationId,
        idempotencyKey: idempotencyKeyPublic,
        messageId,
      },
      { "x-correlation-id": correlationId }
    );
  } catch (err: any) {
    safeLog("error", {
      msg: "unhandled_error",
      correlationId,
      errorName: err?.name || "Error",
      errorMessage: String(err?.message || err),
    });

    return json(
      500,
      {
        ok: false,
        error: "Internal error",
        errorCode: "INTERNAL_ERROR",
        correlationId,
      },
      { "x-correlation-id": correlationId }
    );
  }
};
