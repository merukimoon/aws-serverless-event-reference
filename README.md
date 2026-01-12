# serverless-contact

Serverless contact form API built with AWS SAM + Lambda (Node.js 20 + TypeScript/esbuild) + DynamoDB.

## Architecture diagram (text)

```
Client
  -> API Gateway (HTTP API)
    -> ContactApiFunction (Lambda)
      -> DynamoDB (messages + idempotency)
      -> EventBridge (ContactSubmitted, best-effort)
        -> Rule
          -> SQS (ContactEventsQueue)
            -> ContactWorkerFunction (Lambda)
              -> (no external delivery; adapters are dry-run only)
          -> SQS DLQ (ContactEventsDLQ) after maxReceiveCount = 5
```

## Components (high level)

- API Gateway (HTTP API) routes to a single Lambda function
  - `GET /health` for liveness checks
  - `POST /contact` to accept contact form submissions (returns `202`)
- DynamoDB tables:
  - `serverless-contact-messages` stores contact messages (includes PII at rest)
  - `serverless-contact-idempotency` stores idempotency keys (conditional writes)
  - `serverless-contact-processing-state` stores worker message processing state (no PII)
- EventBridge (best-effort publish from API):
  - publishes a non-PII `ContactSubmitted` event
- Asynchronous processing:
  - EventBridge Rule -> SQS Queue (+ DLQ) -> Worker Lambda
- TTL is enabled on all DynamoDB tables via the `ttl` attribute (epoch seconds)

## API

- `GET /health` -> `200` `{ "ok": true }`
- `POST /contact` -> `202 Accepted`
  - Idempotency header: `Idempotency-Key` or `x-idempotency-key` (case-insensitive)
  - Correlation header: `x-correlation-id` (case-insensitive)
  - Response header: `x-correlation-id`
  - Response body returns a safe `idempotencyKey` hash (not the raw key)
  - Requires header: `Content-Type: application/json` (charset allowed)
  - Required fields: `name`, `email`, `message` (validated)
  - Body size is limited defensively to 64KiB in the handler

## Repo layout

- `template.yaml` - AWS SAM template
- `samconfig.toml` - SAM CLI config
- `Makefile` - Windows-friendly local workflow
- `events/` - `sam local invoke` payloads
- `src/api/` - API Lambda code + per-function `package.json`
- `src/worker/` - Worker Lambda code + per-function `package.json`

## Local mode (`IS_LOCAL`)

Local mode is enabled when either of these is true:

- `IS_LOCAL=true` (explicit flag; useful for unit tests or direct invocation)
- `AWS_SAM_LOCAL` is set (SAM sets this automatically when using `sam local`)

In local mode, the API handler:

- Does **not** write to DynamoDB
- Does **not** publish to EventBridge
- Returns the same HTTP responses as AWS mode
- Uses an in-memory idempotency map so repeated `POST /contact` calls with the same key still behave idempotently

## Idempotency

`POST /contact` is idempotent:

- Preferred: provide `Idempotency-Key` / `x-idempotency-key` (case-insensitive)
- If missing, the handler falls back to a deterministic hash of `email|message` to reduce accidental duplicates
- In AWS mode, DynamoDB conditional writes enforce "first write wins"; duplicates return `202` with `duplicate: true`

## TTL

All DynamoDB tables have TTL enabled on attribute `ttl` (epoch seconds). TTL durations are configured via:

- `IDEMPOTENCY_TTL_SECONDS` (default in template: `900`)
- `MESSAGE_TTL_SECONDS` (default in template: `604800`)
- `PROCESSING_STATE_TTL_SECONDS` (default in template: `2592000`)

## EventBridge (best effort)

In AWS mode, after a contact is successfully persisted, the API publishes a non-PII EventBridge event:

- `Source`: `serverless-contact`
- `DetailType`: `ContactSubmitted`
- `EventBusName`: `EVENT_BUS_NAME` (default: `default`)
- `Detail` JSON (no PII):
  - `messageId` (UUID)
  - `correlationId`
  - `receivedAt` (ISO timestamp)
  - `idempotencyKeyHash` (SHA-256; not the raw key)

If publishing fails, the request still returns `202` and a structured error is logged.

## Asynchronous Processing (SQS + Worker)

This repo wires asynchronous processing as:

`ContactSubmitted` (EventBridge) -> `ContactEventsQueue` (SQS) -> `ContactWorkerFunction` (Lambda)

Reliability behavior:

- The worker throws on invalid payloads to trigger retries.
- SQS redrives to `ContactEventsDLQ` after `maxReceiveCount = 5`.
- The worker is configured with `BatchSize: 1` so a single bad message does not block unrelated messages.

What is intentionally not implemented:

- Email delivery / Slack / webhooks / any external side effects

## Delivery Pipeline (Worker)

The worker processes each SQS record by parsing a `ContactSubmitted` envelope (non-PII) and running a delivery pipeline.

Design goals:

- Adapter pattern so real integrations can be added later without changing the handler flow.
- Clear retry semantics: transient failures trigger SQS retries; permanent failures are logged and the worker continues.
- PII-safe logging: no raw email/message fields are ever logged by the worker.

How it works:

- `DELIVERY_TARGETS` controls which adapters run (comma-separated): `email`, `slack`, `webhook` (default: `email`).
- Each adapter returns `success`, or a `permanentFailure` signal when a failure should _not_ be retried.
- Any thrown error is treated as transient and bubbles up so SQS can retry / DLQ.

Dry-run only (no external calls):

- `SIMULATE_DELIVERY_FAILURE=true` forces adapters to fail.
- `FAILURE_MODE=transient|permanent` controls whether the adapter throws (retry) or returns a permanent failure (no retry).

## Worker message-level processing semantics

SQS is an at-least-once delivery system, so the worker may receive duplicates (retries, concurrency, or DLQ redrive).

To ensure the delivery pipeline runs at most once per `ContactSubmitted.detail.messageId`, the worker stores a small (non-PII) processing state item in DynamoDB:

- Key: `pk = "msg#<messageId>"`
- Fields: `status` (`PROCESSING` | `PROCESSED` | `FAILED`), `attempts`, `updatedAt`, optional `lastErrorCode`, and `ttl`

Behavior:

- First time: create `PROCESSING`, run delivery pipeline, then mark `PROCESSED`.
- Duplicate + `PROCESSED`: log `worker_message_already_processed`, skip delivery, and do not throw.
- Duplicate + `PROCESSING`: throw a transient error so SQS retries later.
- On thrown errors: mark `FAILED` (increment `attempts`, set `lastErrorCode`) and rethrow so SQS can retry / DLQ.

Delivery-level idempotency (per target) remains unchanged and continues to protect external side effects if a message is retried while `FAILED`.

No PII is stored or logged by the worker processing state (only identifiers and coarse error codes).

## Observability

- AWS X-Ray tracing is enabled for both Lambdas via `Tracing: Active` (SAM).
- Lightweight metrics are emitted via CloudWatch Embedded Metric Format (EMF) logs (no PII):
  - `contact.accepted`, `contact.duplicate`
  - `eventbridge.publish.success`, `eventbridge.publish.failed`
  - `worker.processed`, `worker.failed`
- CloudWatch alarms (infrastructure only, no notifications wired yet):
  - Worker Lambda `Errors > 0`
  - DLQ `ApproximateNumberOfMessagesVisible > 0`

## API safety defaults

- Throttling is configured at the HTTP API stage level (see `template.yaml`):
  - `ThrottlingRateLimit: 50` and `ThrottlingBurstLimit: 100`
- CORS origins are parameterized for production:
  - `CorsAllowedOrigins` (do not use `*` in production)
- Payload size limits:
  - API Gateway/Lambda enforce platform limits (varies by service); additionally the handler enforces `message` max length (5000 chars) and `email` max length (320 chars).
- Standard security headers are set by the Lambda response (safe defaults for an API).

## Deployment parameters

- `TableNamePrefix`: sets DynamoDB table names per environment.
- `CorsAllowedOrigins`: sets allowed CORS origins.
- `EventBusName`: selects the EventBridge bus and scopes IAM permissions.
- `EnableXRayTracing`: enables/disables Lambda X-Ray tracing (Active vs PassThrough).

## Verify locally (Windows)

Prereqs: AWS SAM CLI, Docker Desktop, GNU Make, Node.js 20.

```powershell
make verify   # unit tests + typecheck + sam validate + sam build
```

Run (foreground):

```powershell
make start
```

Then in another terminal:

```powershell
make health
make contact
```

Exercise the async path locally (POST /contact then invoke worker):

```powershell
make local-async
```

Debug (captures `sam local` logs to `.sam-logs/`):

```powershell
make start-debug
make logs
```

Invoke the worker locally with a sample SQS event:

```powershell
make invoke-worker
```

Notes:

- `sam local` does not emulate the full EventBridge Rule -> SQS delivery path; use `events/worker-sqs.json` for local worker invocation.
- The first `sam local start-api` run can be slow on Windows while Docker pulls/warms images; retry if you see transient `502`/timeouts.

## Unit tests

Tests live under:

- `src/api/__tests__` (HTTP API handler)
- `src/worker/__tests__` (SQS worker + delivery orchestration)

All tests run without AWS credentials (AWS SDK clients are mocked).

```powershell
npm install
npm test
npm run typecheck

# Watch mode
npm run test:watch
```

## Cleanup (destructive, manual)

This deletes the deployed stack in AWS:

```powershell
sam delete --stack-name serverless-contact
```

## Cost notes (qualitative)

- DynamoDB (PAY_PER_REQUEST) and HTTP API scale with request volume; low traffic stays low-cost.
- EventBridge + SQS add per-event/request cost but provide decoupling and retries.
- CloudWatch Logs and X-Ray tracing can become noticeable at high volume; tune log verbosity and trace sampling as needed.
