import { describe, expect, it, vi, beforeEach } from "vitest";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import * as ddb from "@aws-sdk/lib-dynamodb";
import { createHash } from "node:crypto";

const { eventBridgeSend } = vi.hoisted(() => ({
  eventBridgeSend: vi.fn(),
}));

vi.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: class DynamoDBClient {
    destroy() {}
  },
}));

vi.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: class EventBridgeClient {
    send = eventBridgeSend;
  },
  PutEventsCommand: class PutEventsCommand {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K];
};

const makeEvent = (
  partial: DeepPartial<APIGatewayProxyEventV2>
): APIGatewayProxyEventV2 => {
  const base: APIGatewayProxyEventV2 = {
    version: "2.0",
    routeKey: "",
    rawPath: "/",
    rawQueryString: "",
    cookies: [],
    headers: {},
    queryStringParameters: undefined,
    requestContext: {
      accountId: "<ACCOUNT_ID>",
      apiId: "test",
      domainName: "localhost",
      domainPrefix: "localhost",
      http: {
        method: "GET",
        path: "/",
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "vitest",
      },
      requestId: "req-1",
      routeKey: "",
      stage: "$default",
      time: "01/Jan/2026:00:00:00 +0000",
      timeEpoch: 1767225600,
    },
    body: undefined,
    pathParameters: undefined,
    stageVariables: undefined,
    isBase64Encoded: false,
  };

  return { ...base, ...(partial as any) } as APIGatewayProxyEventV2;
};

const parseBody = (resBody: string | undefined): any =>
  resBody ? JSON.parse(resBody) : undefined;

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

const asStructuredResult = (res: any): APIGatewayProxyStructuredResultV2 => {
  if (typeof res === "string") {
    throw new Error("Expected APIGatewayProxyStructuredResultV2, got string");
  }
  return res as APIGatewayProxyStructuredResultV2;
};

beforeEach(() => {
  delete (globalThis as any).__serverlessContactLocalState;
  vi.clearAllMocks();
  vi.resetModules();
});

describe("handler", () => {
  it("GET /health returns 200 { ok: true }", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "GET /health",
        rawPath: "/health",
        requestContext: {
          http: { method: "GET", path: "/health" } as any,
          requestId: "req-health",
          routeKey: "GET /health",
        } as any,
      })
    ));

    expect(res.statusCode).toBe(200);
    expect(parseBody(res.body)).toEqual({ ok: true });
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-health");
    expect(eventBridgeSend).not.toHaveBeenCalled();
  });

  it("POST /contact returns 202 for valid payload (local mode)", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: { "Idempotency-Key": "abc", "content-type": "application/json" },
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-contact",
          routeKey: "POST /contact",
        } as any,
        body: JSON.stringify({
          name: "Ada Lovelace",
          email: "ada@example.com",
          message: "Hello",
        }),
      })
    ));

    expect(res.statusCode).toBe(202);
    const body = parseBody(res.body);
    expect(body.accepted).toBe(true);
    expect(body.mode).toBe("local");
    expect(body.idempotencyKey).toBe(sha256("abc"));
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-contact");
    expect(eventBridgeSend).not.toHaveBeenCalled();
  });

  it("POST /contact is idempotent for same Idempotency-Key (AWS mode, mocked DDB)", async () => {
    process.env.IS_LOCAL = "";
    delete process.env.AWS_SAM_LOCAL;
    process.env.AWS_REGION = "us-east-1";
    process.env.CONTACT_MESSAGES_TABLE = "messages";
    process.env.IDEMPOTENCY_TABLE = "idempotency";
    process.env.IDEMPOTENCY_TTL_SECONDS = "900";
    process.env.MESSAGE_TTL_SECONDS = "604800";
    process.env.EVENT_BUS_NAME = "default";

    const send = vi.fn();
    const fromSpy = vi
      .spyOn(ddb.DynamoDBDocumentClient, "from")
      .mockReturnValue({ send } as any);

    let idemPuts = 0;
    let messagePuts = 0;
    let firstMessageId: string | undefined;

    send.mockImplementation(async (command: any) => {
      const input = command?.input as any;
      if (!input?.TableName) throw new Error("Expected TableName");

      if (input.TableName === "idempotency" && input.Key?.pk) {
        return { Item: { pk: input.Key.pk, messageId: firstMessageId } };
      }

      if (input.TableName === "idempotency" && input.Item?.pk) {
        idemPuts += 1;
        if (idemPuts > 1) {
          const err: any = new Error("ConditionalCheckFailedException");
          err.name = "ConditionalCheckFailedException";
          throw err;
        }
        firstMessageId = String(input.Item?.messageId || "");
        return {};
      }

      if (input.TableName === "messages") {
        messagePuts += 1;
        return {};
      }

      throw new Error(`Unexpected table: ${input.TableName}`);
    });

    const { handler } = await import("../handler");

    const event = makeEvent({
      routeKey: "POST /contact",
      rawPath: "/contact",
      headers: { "Idempotency-Key": "same-key", "content-type": "application/json" },
      requestContext: {
        http: { method: "POST", path: "/contact" } as any,
        requestId: "req-aws",
        routeKey: "POST /contact",
      } as any,
      body: JSON.stringify({
        name: "Ada Lovelace",
        email: "ada@example.com",
        message: "Hello from AWS mode",
      }),
    });

    const r1 = asStructuredResult(await handler(event));
    expect(r1.statusCode).toBe(202);
    expect(parseBody(r1.body).accepted).toBe(true);
    expect(String(r1.headers?.["x-correlation-id"])).toBe("req-aws");

    const r2 = asStructuredResult(await handler(event));
    expect(r2.statusCode).toBe(202);
    const b2 = parseBody(r2.body);
    expect(b2.duplicate).toBe(true);
    expect(typeof b2.messageId).toBe("string");
    expect(b2.messageId).toBe(parseBody(r1.body).messageId);
    expect(String(r2.headers?.["x-correlation-id"])).toBe("req-aws");

    expect(fromSpy).toHaveBeenCalledTimes(1);
    expect(idemPuts).toBe(2);
    expect(messagePuts).toBe(1);

    expect(eventBridgeSend).toHaveBeenCalledTimes(1);
    const cmd = eventBridgeSend.mock.calls[0]?.[0] as any;
    expect(cmd?.input?.Entries?.[0]?.DetailType).toBe("ContactSubmitted");
    expect(cmd?.input?.Entries?.[0]?.Source).toBe("serverless-contact");
    expect(cmd?.input?.Entries?.[0]?.EventBusName).toBe("default");
    const detail = JSON.parse(cmd.input.Entries[0].Detail);
    expect(detail.correlationId).toBe("req-aws");
    expect(typeof detail.messageId).toBe("string");
    expect(typeof detail.receivedAt).toBe("string");
    expect(typeof detail.idempotencyKeyHash).toBe("string");
    expect(detail).not.toHaveProperty("email");
    expect(detail).not.toHaveProperty("message");
  });

  it("POST /contact returns 400 on validation errors", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: { "content-type": "application/json" },
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-bad",
          routeKey: "POST /contact",
        } as any,
        body: JSON.stringify({ email: "ada@example.com" }),
      })
    ));

    expect(res.statusCode).toBe(400);
    const body = parseBody(res.body);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe("INVALID_PAYLOAD");
    expect(body.message).toBe("Invalid payload");
    expect(Array.isArray(body.errors)).toBe(true);
    const fields = (body.errors as any[]).map((e) => String(e.field));
    expect(fields).toContain("name");
    expect(fields).toContain("message");
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-bad");
    expect(eventBridgeSend).not.toHaveBeenCalled();
  });

  it("POST /contact returns 415 when Content-Type is missing", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: {},
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-415",
          routeKey: "POST /contact",
        } as any,
        body: JSON.stringify({ name: "Ada", email: "ada@example.com", message: "Hi" }),
      })
    ));

    expect(res.statusCode).toBe(415);
    const body = parseBody(res.body);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-415");
  });

  it("POST /contact returns 415 when Content-Type is not JSON", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: { "content-type": "text/plain" },
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-415b",
          routeKey: "POST /contact",
        } as any,
        body: "hello",
      })
    ));

    expect(res.statusCode).toBe(415);
    const body = parseBody(res.body);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-415b");
  });

  it("POST /contact accepts application/json with charset", async () => {
    process.env.IS_LOCAL = "true";

    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: { "content-type": "application/json; charset=utf-8", "Idempotency-Key": "k1" },
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-charset",
          routeKey: "POST /contact",
        } as any,
        body: JSON.stringify({ name: "Ada", email: "ada@example.com", message: "Hi" }),
      })
    ));

    expect(res.statusCode).toBe(202);
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-charset");
  });

  it("POST /contact returns 413 when body exceeds limit", async () => {
    process.env.IS_LOCAL = "true";

    const bigMessage = "a".repeat(70 * 1024);
    const { handler } = await import("../handler");
    const res = asStructuredResult(await handler(
      makeEvent({
        routeKey: "POST /contact",
        rawPath: "/contact",
        headers: { "content-type": "application/json" },
        requestContext: {
          http: { method: "POST", path: "/contact" } as any,
          requestId: "req-413",
          routeKey: "POST /contact",
        } as any,
        body: JSON.stringify({ name: "Ada", email: "ada@example.com", message: bigMessage }),
      })
    ));

    expect(res.statusCode).toBe(413);
    const body = parseBody(res.body);
    expect(body.ok).toBe(false);
    expect(body.errorCode).toBe("PAYLOAD_TOO_LARGE");
    expect(String(res.headers?.["x-correlation-id"])).toBe("req-413");
  });
});
