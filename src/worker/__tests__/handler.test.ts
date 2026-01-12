import { describe, expect, it, vi, beforeEach } from "vitest";
import type { SQSEvent } from "aws-lambda";

const processingStateRepo = {
  startProcessing: vi.fn(),
  markProcessed: vi.fn(),
  recordFailure: vi.fn(),
};

vi.mock("../state/processingStateRepo", () => ({
  createProcessingStateRepo: () => processingStateRepo,
}));

import { handler } from "../handler";

const makeEvent = (body: string): SQSEvent => ({
  Records: [
    {
      messageId: "sqs-1",
      receiptHandle: "rh",
      body,
      attributes: {
        ApproximateReceiveCount: "1",
        SentTimestamp: "0",
        SenderId: "sender",
        ApproximateFirstReceiveTimestamp: "0",
      },
      messageAttributes: {},
      md5OfBody: "md5",
      eventSource: "aws:sqs",
      eventSourceARN: "arn:aws:sqs:<REGION>:<ACCOUNT_ID>:<QUEUE_NAME>",
      awsRegion: "us-east-1",
    },
  ],
});

beforeEach(() => {
  vi.restoreAllMocks();
  delete process.env.DELIVERY_TARGETS;
  delete process.env.SIMULATE_DELIVERY_FAILURE;
  delete process.env.FAILURE_MODE;
  delete (globalThis as any).__serverlessContactWorkerIdempotencyStores;

  processingStateRepo.startProcessing.mockResolvedValue({ started: true, status: "PROCESSING" });
  processingStateRepo.markProcessed.mockResolvedValue(undefined);
  processingStateRepo.recordFailure.mockResolvedValue(undefined);
});

describe("worker handler", () => {
  it("processes a valid ContactSubmitted envelope", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-1",
        correlationId: "corr-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    await handler(makeEvent(body));

    expect(processingStateRepo.startProcessing).toHaveBeenCalledWith("msg-1");
    expect(processingStateRepo.markProcessed).toHaveBeenCalledWith("msg-1");
    expect(logSpy).toHaveBeenCalled();
    const payloads = logSpy.mock.calls.map((c) => String(c[0]));
    expect(payloads.join("\n")).toContain("delivery_would_send_email");
    expect(payloads.join("\n")).toContain("contact_event_processed");
    expect(payloads.join("\n")).toContain("msg-1");
    expect(payloads.join("\n")).toContain("corr-1");
  });

  it("skips duplicate already processed messages (message-level idempotency)", async () => {
    process.env.DELIVERY_TARGETS = "email";
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-dup-1",
        correlationId: "corr-dup-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    processingStateRepo.startProcessing
      .mockResolvedValueOnce({ started: true, status: "PROCESSING" })
      .mockResolvedValueOnce({ started: false, status: "PROCESSED" });

    await handler(makeEvent(body));
    await handler(makeEvent(body));

    const lines = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    const sendCount = (lines.match(/delivery_would_send_email/g) || []).length;
    expect(sendCount).toBe(1);
    expect(lines).toContain("worker_message_already_processed");
  });

  it("throws on in-progress messages to allow SQS retry", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-in-progress-1",
        correlationId: "corr-in-progress-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    processingStateRepo.startProcessing.mockResolvedValueOnce({ started: false, status: "PROCESSING" });

    await expect(handler(makeEvent(body))).rejects.toThrow(/already processing/i);
    expect(processingStateRepo.recordFailure).not.toHaveBeenCalled();

    const lines = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(lines).not.toContain("delivery_would_send_email");
  });

  it("records failures and rethrows on delivery errors", async () => {
    process.env.DELIVERY_TARGETS = "email";
    process.env.SIMULATE_DELIVERY_FAILURE = "true";
    process.env.FAILURE_MODE = "transient";

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-fail-1",
        correlationId: "corr-fail-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    await expect(handler(makeEvent(body))).rejects.toThrow(/Simulated transient email delivery failure/i);
    expect(processingStateRepo.recordFailure).toHaveBeenCalledWith("msg-fail-1", "DELIVERY_TRANSIENT");
    expect(processingStateRepo.markProcessed).not.toHaveBeenCalledWith("msg-fail-1");

    const lines = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(lines).toContain("contact_event_failed");
  });

  it("throws on invalid JSON", async () => {
    await expect(handler(makeEvent("{not-json"))).rejects.toThrow(/Invalid JSON/i);
    expect(processingStateRepo.recordFailure).not.toHaveBeenCalled();
  });

  it("throws on missing required fields", async () => {
    const body = JSON.stringify({
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      detail: { messageId: "", correlationId: "corr-1", receivedAt: "x" },
    });
    await expect(handler(makeEvent(body))).rejects.toThrow(/Missing detail\.messageId/i);
    expect(processingStateRepo.recordFailure).not.toHaveBeenCalled();
  });

  it("throws on transient delivery failure", async () => {
    process.env.DELIVERY_TARGETS = "email";
    process.env.SIMULATE_DELIVERY_FAILURE = "true";
    process.env.FAILURE_MODE = "transient";

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-1",
        correlationId: "corr-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    await expect(handler(makeEvent(body))).rejects.toThrow(/Simulated transient email delivery failure/i);
    const lines = logSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(lines).toContain("contact_event_failed");
    expect(lines).toContain("corr-1");
    expect(processingStateRepo.recordFailure).toHaveBeenCalledWith("msg-1", "DELIVERY_TRANSIENT");
  });

  it("does not throw on permanent delivery failure", async () => {
    process.env.DELIVERY_TARGETS = "email";
    process.env.SIMULATE_DELIVERY_FAILURE = "true";
    process.env.FAILURE_MODE = "permanent";

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const body = JSON.stringify({
      version: "0",
      id: "evt-1",
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      time: "2026-01-02T12:00:00Z",
      region: "us-east-1",
      resources: [],
      detail: {
        messageId: "msg-1",
        correlationId: "corr-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    await expect(handler(makeEvent(body))).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("contact_event_processed");
    expect(processingStateRepo.markProcessed).toHaveBeenCalledWith("msg-1");
  });
});
