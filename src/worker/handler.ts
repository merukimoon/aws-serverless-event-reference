import type { SQSEvent } from "aws-lambda";
import { parseContactSubmittedFromSqsBody } from "./domain/contactSubmitted";
import { deliverContactSubmitted } from "./delivery/orchestrator";
import { createProcessingStateRepo } from "./state/processingStateRepo";

const nowIso = () => new Date().toISOString();

type WorkerErrorCode =
  | "INVALID_PAYLOAD"
  | "DELIVERY_TRANSIENT"
  | "DELIVERY_PERMANENT"
  | "UNKNOWN";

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
    Component: "worker",
  };
  line[metricName] = value;
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(line));
};

const asDeliveryErrorCode = (err: unknown): WorkerErrorCode => {
  const msg = err instanceof Error ? err.message : String(err);
  if (/unknown delivery target|missing adapter/i.test(msg)) return "DELIVERY_PERMANENT";
  if (/delivery already in progress|message already processing|simulated transient|transient/i.test(msg))
    return "DELIVERY_TRANSIENT";
  return "UNKNOWN";
};

export const handler = async (event: SQSEvent): Promise<void> => {
  const processingState = createProcessingStateRepo(process.env as any);

  for (const record of event.Records) {
    let correlationId: string | undefined;
    let messageId: string | undefined;
    let processingStarted = false;
    try {
      const detail = parseContactSubmittedFromSqsBody(record.body);
      correlationId = detail.correlationId;
      messageId = detail.messageId;

      const started = await processingState.startProcessing(detail.messageId);
      if (!started.started) {
        if (started.status === "PROCESSED") {
          // eslint-disable-next-line no-console
          console.log(
            JSON.stringify({
              level: "info",
              ts: nowIso(),
              service: "serverless-contact",
              component: "worker",
              msg: "worker_message_already_processed",
              messageId: detail.messageId,
              correlationId: detail.correlationId,
              sqsMessageId: record.messageId,
            })
          );
          continue;
        }
        if (started.status === "PROCESSING") {
          throw new Error("Message already processing");
        }
        throw new Error(`Message is in unexpected processing state: ${started.status}`);
      }
      processingStarted = true;

      await deliverContactSubmitted(detail);
      await processingState.markProcessed(detail.messageId);

      emitMetric("worker.processed", 1);

      // PII-safe: log identifiers only (no email/message).
      // eslint-disable-next-line no-console
      console.log(
        JSON.stringify({
          level: "info",
          ts: nowIso(),
          service: "serverless-contact",
          component: "worker",
          msg: "contact_event_processed",
          messageId: detail.messageId,
          correlationId: detail.correlationId,
          receivedAt: detail.receivedAt,
          sqsMessageId: record.messageId,
        })
      );
    } catch (err) {
      emitMetric("worker.failed", 1);

      let errorCode: WorkerErrorCode | undefined;
      if (processingStarted && messageId) {
        errorCode = asDeliveryErrorCode(err);
        try {
          await processingState.recordFailure(messageId, errorCode);
        } catch {
          // Best-effort; rethrow original error for SQS retry/DLQ behavior.
        }
      } else if (messageId) {
        errorCode = asDeliveryErrorCode(err);
      } else {
        errorCode = "INVALID_PAYLOAD";
      }

      // eslint-disable-next-line no-console
      console.log(
        JSON.stringify({
          level: "error",
          ts: nowIso(),
          service: "serverless-contact",
          component: "worker",
          msg: "contact_event_failed",
          sqsMessageId: record.messageId,
          messageId,
          correlationId,
          errorCode,
          errorName: err instanceof Error ? err.name : "Error",
          errorMessage: err instanceof Error ? err.message : String(err),
        })
      );
      throw err;
    }
  }
};
