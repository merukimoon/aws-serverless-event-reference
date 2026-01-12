# Project Intent

This repository is an AWS SAM serverless application consisting of:

- An HTTP API Lambda (`src/api`)
- An asynchronous worker Lambda (`src/worker`)

The components are wired via EventBridge → SQS → Lambda, with DynamoDB used for persistence and idempotency/state tracking.

## Contracts that must never be broken

HTTP API

- `POST /contact` is safe and idempotent.
- `POST /contact` returns `202` on success.
- EventBridge publishing is best-effort and must not change the HTTP outcome.
- Duplicate submissions with the same idempotency key must not create new work.

Health check

- `GET /health` is fast, dependency-light, and returns `{ "ok": true }`.

Worker semantics

- Worker logic must remain correct under at-least-once delivery.
- Duplicate messages and retries must not cause double-processing.
- Retryable failures must throw to allow SQS retries.

PII and logging

- Do not log raw PII fields (`name`, `email`, `message`, or full payloads).
- Worker logs must not include raw message content.
- Prefer stable identifiers (`messageId`, `correlationId`, hashes).

Infrastructure

- `template.yaml` is the authoritative infrastructure definition.
- Do not change resource names, outputs, or permissions unless explicitly required.

## Architectural constraints

- API and worker codebases are independent (`src/api` and `src/worker` each have their own `package.json`, `tsconfig.json`, and tests).
- Do not introduce cross-package imports between API and worker.
- Runtime target is `nodejs20.x`.
- Builds use SAM with `esbuild` (via template metadata).
- Local mode (`IS_LOCAL` or `AWS_SAM_LOCAL`) must remain side-effect free:
  - no AWS writes or publishes
  - preserve HTTP status codes and response shapes

# Source of Truth Commands

## Canonical validation command

- `npm run verify` (repo root) is the single source of truth.
  It runs tests, typecheck, `sam validate`, and `sam build`.

## CI expectations

- CI must use `npm ci` (root) followed by `npm run verify`.
- If new validation steps are added, wire them into `npm run verify`.

## Local convenience

- The `Makefile` exists for local development convenience, especially on Windows.
- CI must not depend on `make`.

# Working Rules for Agents

## Do / Don’t

Do

- Make the smallest viable change.
- Preserve HTTP status codes, headers, and response bodies.
- Add or update Vitest tests when behavior changes.
- Keep changes runnable without AWS credentials.

Don’t

- Don’t refactor or reorganize code unless explicitly requested.
- Don’t add or upgrade dependencies without clear justification.
- Don’t modify `template.yaml` unless the task requires infra changes.
- Don’t introduce Bash-only assumptions.

## Required workflow

1. Understand existing behavior and constraints.
2. Propose a short plan if the change spans multiple files or infra.
3. Implement with minimal diff.
4. Verify using `npm run verify`.
5. Summarize changes and list modified files.

# Development Conventions

## TypeScript

- Keep strict typing.
- Avoid `any` unless narrowly justified.
- Treat Lambda handlers as boundary code:
  - validate inputs
  - return stable shapes
  - keep side effects explicit

## Testing (Vitest)

- Tests must be deterministic and run without AWS credentials.
- Mock AWS SDK clients and time where required.
- Tests live in the owning package (`src/api` or `src/worker`).

## Logging and error handling

- Use structured JSON logs.
- Always include `correlationId` when available.
- Do not log PII or full payloads.
- API errors must return stable error bodies.
- Worker errors should throw when retries are appropriate.

# Platform Notes

- Assume Windows-first development (PowerShell).
- Use `curl.exe` in command examples.
- `sam local` typically requires Docker Desktop.
- `sam validate` and `sam build` must work without AWS credentials.

# Self-Review Checklist

- Stayed within scope.
- Preserved API and worker contracts.
- Avoided logging PII.
- Updated or added Vitest tests where behavior changed.
- Ensured `npm run verify` passes.
- Kept commands and guidance Windows-friendly.
