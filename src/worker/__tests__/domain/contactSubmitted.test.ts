import { describe, expect, it } from "vitest";
import { parseContactSubmittedFromSqsBody } from "../../domain/contactSubmitted";

describe("parseContactSubmittedFromSqsBody", () => {
  it("parses a valid ContactSubmitted envelope", () => {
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
        ignoredExtraField: "ok",
      },
    });

    expect(parseContactSubmittedFromSqsBody(body)).toEqual({
      messageId: "msg-1",
      correlationId: "corr-1",
      receivedAt: "2026-01-02T12:00:00Z",
    });
  });

  it("throws when required fields are missing", () => {
    const body = JSON.stringify({
      "detail-type": "ContactSubmitted",
      source: "serverless-contact",
      detail: {
        correlationId: "corr-1",
        receivedAt: "2026-01-02T12:00:00Z",
      },
    });

    expect(() => parseContactSubmittedFromSqsBody(body)).toThrow(/Missing detail\.messageId/i);
  });
});

