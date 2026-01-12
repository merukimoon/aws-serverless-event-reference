export type ContactSubmitted = Readonly<{
  messageId: string;
  correlationId: string;
  receivedAt: string;
}>;

type EventBridgeEnvelope = {
  source?: unknown;
  ["detail-type"]?: unknown;
  detail?: unknown;
};

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === "string" && v.trim().length > 0;

const parseJsonObject = (body: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error("Invalid JSON body");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Body must be a JSON object");
  }

  return parsed as Record<string, unknown>;
};

export const parseContactSubmittedFromSqsBody = (body: string): ContactSubmitted => {
  const parsed = parseJsonObject(body);
  const env = parsed as EventBridgeEnvelope;

  if (env.source !== "serverless-contact") {
    throw new Error("Unexpected event source");
  }
  if (env["detail-type"] !== "ContactSubmitted") {
    throw new Error("Unexpected detail-type");
  }
  if (!env.detail || typeof env.detail !== "object" || Array.isArray(env.detail)) {
    throw new Error("Missing detail object");
  }

  const detail = env.detail as Record<string, unknown>;
  const messageId = detail.messageId;
  const correlationId = detail.correlationId;
  const receivedAt = detail.receivedAt;

  if (!isNonEmptyString(messageId)) throw new Error("Missing detail.messageId");
  if (!isNonEmptyString(correlationId)) throw new Error("Missing detail.correlationId");
  if (!isNonEmptyString(receivedAt)) throw new Error("Missing detail.receivedAt");

  return { messageId, correlationId, receivedAt };
};

