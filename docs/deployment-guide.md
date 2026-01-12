File: docs/deployment-guide.md

# Serverless Contact: AWS SAM Deployment & Setup Guide

This guide explains how to install, configure, and deploy this repository from scratch using AWS SAM and CloudFormation. It also captures the real deployment lessons learned during early iterations (IAM and tagging permissions, CloudFormation rollback/delete states, region drift, and API Gateway v2 CORS pitfalls).

## 1. Introduction

### What this project is

`serverless-contact` is a serverless contact form API and asynchronous worker built on AWS.

### High-level architecture overview

```
Client
  -> API Gateway (HTTP API v2)
    -> ContactApiFunction (Lambda)
      -> DynamoDB (messages + idempotency)
      -> EventBridge (ContactSubmitted, best-effort)
        -> Rule
          -> SQS (ContactEventsQueue + DLQ)
            -> ContactWorkerFunction (Lambda)
              -> DynamoDB (processing-state, no PII)
              -> delivery pipeline (dry-run adapters)
  -> CloudWatch (alarms + dashboard)
```

The authoritative infrastructure definition lives in `template.yaml` and is deployed via `sam build`/`sam deploy` (CloudFormation).

### Why AWS SAM was chosen

AWS SAM is used because it:

- Keeps infrastructure and code together (template + function source).
- Produces CloudFormation you can review and audit.
- Supports local builds and local invocation (`sam local`) using Docker.
- Manages packaging for Lambda artifacts (including a managed S3 bucket for deployment artifacts).

## 2. Prerequisites

### AWS account

- An AWS account you can deploy to.
- Permission to create IAM users/roles/policies (for the admin step) and to deploy CloudFormation stacks (for the deployer step).

### Required tools

- AWS CLI v2 (`aws`)
- AWS SAM CLI (`sam`)
- Docker Desktop (required for `sam local`)
- Node.js 20 (the Lambdas target `nodejs20.x`)
- GNU Make (optional, but recommended on Windows for the repo’s workflow)

Recommended checks:

```bash
aws --version
sam --version
docker --version
node --version
npm --version
make --version
```

### Supported OS notes (Windows specifics)

This repo is “Windows-friendly”:

- The root `Makefile` shells out to PowerShell (`powershell.exe`) to avoid `cmd.exe` quirks.
- Local development commands are designed to work in a typical Windows + Docker Desktop + SAM CLI setup.

If you are using WSL, you can still run `sam` and `node` from Linux, but note that the provided `Makefile` is intentionally PowerShell-first.

## 3. AWS Account & IAM Model

This project works best with a deliberate IAM model: **one admin identity** (rarely used) and **one deployer identity** (used for day-to-day deployments).

### Clear separation of roles

#### Admin user (or admin role)

Responsibilities:

- Create and manage the deployer identity (user/role).
- Create/attach IAM policies.
- Perform account-level guardrail changes when needed (rare).

#### Deployer user (or deployer role)

Responsibilities:

- Run `sam build`, `sam deploy`, `sam delete`, and read CloudFormation events.
- Own the blast radius of day-to-day deployments while staying least-privileged.

### Why this separation exists

Separation reduces risk:

- Admin permissions are powerful and easy to misuse.
- Deployment needs broad permissions across many AWS services, but not full account administration.

This separation also improves troubleshooting. If deployment fails due to missing permissions, you fix the deployer policy rather than “just using admin” and losing the ability to reason about required access.

### Least privilege vs convenience

This project intentionally aims for least privilege, but AWS SAM + CloudFormation can require a surprisingly wide set of actions because the stack creates resources across:

- IAM (function roles)
- Lambda
- API Gateway v2 (HTTP API)
- DynamoDB
- SQS (+ DLQ and queue policy)
- EventBridge rules/targets
- CloudWatch alarms and dashboards
- S3 (artifact bucket uploads, and possibly managed-bucket creation)

> **Recommendation**
> Start with a deployer policy that is “broad but bounded” to the project stack (by stack name/prefix and region), then tighten over time once deployments are stable.

### Required IAM policies (Admin vs Deployer)

#### Admin: what you need

Admin needs the ability to create/attach policies to the deployer identity (and optionally manage the SAM managed S3 bucket settings).

If you already have an organizational admin role, use it; do not create a permanent “admin user” just for this repo.

#### Deployer: what you need (conceptual)

The deployer must be able to:

- Create/update/delete CloudFormation stacks and change sets.
- Allow CloudFormation to create/modify the resources defined in `template.yaml`.
- Upload build artifacts to the SAM artifact bucket (managed by SAM unless you supply `--s3-bucket`).

In practice, deployments frequently fail without **tagging permissions**. Several AWS services require explicit tag actions when CloudFormation creates resources with tags.

##### Explicit mention: TagResource / UntagResource requirements

CloudFormation (and SAM) may tag resources automatically (or via `Tags` properties). If the deployer lacks tag permissions, stack creation can fail even if the core “create” actions are allowed.

Common required tagging permissions include (service-specific examples):

- `iam:TagRole` / `iam:UntagRole`
- `lambda:TagResource` / `lambda:UntagResource`
- `dynamodb:TagResource` / `dynamodb:UntagResource`
- `sqs:TagQueue` / `sqs:UntagQueue`
- `events:TagResource` / `events:UntagResource`
- `cloudwatch:TagResource` / `cloudwatch:UntagResource`
- `apigateway:TagResource` / `apigateway:UntagResource` (where supported)

> **Warning**
> “I can create the resource but deployment fails” is often a tagging permission problem. Always check CloudFormation events for `AccessDenied` that mention tagging.

##### Common IAM pitfalls encountered during this project

- Missing tag/untag permissions causing unexpected failures.
- Missing permissions to delete IAM role policies during rollback/stack deletion.
- Confusing which identity needs which permission: the deployer’s credentials are what CloudFormation uses to perform the create/update/delete calls.

## 4. Local Environment Setup

### AWS CLI configuration

Configure AWS CLI credentials using profiles. This repository historically used a named deployer profile.

Example:

```bash
aws configure --profile <AWS_PROFILE>
```

Minimum values:

- Access key / secret (or SSO if your org uses it)
- Default region: `us-east-1`
- Output format: `json`

### Profiles usage

Use `--profile <AWS_PROFILE>` consistently with both AWS CLI and SAM CLI:

```bash
sam deploy --profile <AWS_PROFILE> --region us-east-1
aws cloudformation describe-stacks --stack-name serverless-contact --profile <AWS_PROFILE> --region us-east-1
```

### Region selection (why `us-east-1`)

This project’s deployment history showed that region drift is a real source of confusion:

- You can successfully build locally and then deploy into the wrong region if your CLI defaults differ.
- Resources will appear “missing” when you check the console in a different region.

Pick a region and stick to it. The documented region for this project is `us-east-1`.

> **Important**
> Always pass `--region us-east-1` during early setup until you’re confident your profile defaults match.

### Verifying credentials

Before deploying, confirm which identity you are using:

```bash
aws sts get-caller-identity --profile <AWS_PROFILE> --region us-east-1
```

## 5. Project Configuration

### Overview of `template.yaml`

`template.yaml` defines:

- **HTTP API**: `ContactHttpApi` (API Gateway v2)
- **API Lambda**: `ContactApiFunction` (handles `/contact` and `/health`)
- **Worker Lambda**: `ContactWorkerFunction` (SQS consumer)
- **EventBridge rule**: `ContactSubmittedRule` routes `ContactSubmitted` events to SQS
- **SQS**: `ContactEventsQueue` + `ContactEventsDLQ` + `ContactEventsQueuePolicy`
- **DynamoDB tables**:
  - `ContactMessagesTable` (contains PII at rest)
  - `IdempotencyTable`
  - `ProcessingStateTable` (no PII)
- **CloudWatch**: alarms + `ContactDashboard`

The template also exports outputs you’ll use during verification (`ApiEndpoint`, table names, and queue URLs).

### Parameters and `samconfig.toml`

Template parameters (see `template.yaml`):

- `TableNamePrefix` (default: `serverless-contact`)
- `CorsAllowedOrigins` (default includes localhost)
- `EventBusName` (default: `default`)
- `EnableXRayTracing` (default: `true`)

SAM configuration defaults live in `samconfig.toml` (stack name, deploy behavior, etc.).

> **Note**
> `samconfig.toml` is a convenience. Always treat `template.yaml` as the source of truth for infrastructure.

### CORS configuration (API Gateway v2)

`ContactHttpApi` configures CORS using `CorsConfiguration`:

- `AllowMethods`
- `AllowHeaders`
- `AllowOrigins`

#### Why duplicate headers break deployment

API Gateway v2 validates CORS headers **case-insensitively**. That means these two values are duplicates:

- `x-correlation-id`
- `X-Correlation-Id`

During early deployments, the stack failed with:

```
Duplicated values are not allowed in allow-headers
```

This is a deployment-time validation error from API Gateway v2.

#### Correct `AllowHeaders` examples

Use one normalized form (lowercase is typical):

```yaml
CorsConfiguration:
  AllowHeaders:
    - Content-Type
    - x-correlation-id
    - x-idempotency-key
    - Idempotency-Key
```

#### What NOT to do (with examples)

Do not list the same header twice with different casing:

```yaml
CorsConfiguration:
  AllowHeaders:
    - x-correlation-id
    - X-Correlation-Id # ❌ duplicates are rejected
```

> **Important**
> If you change CORS settings in `template.yaml`, rebuild before deploying. A stale `.aws-sam/build/template.yaml` can reintroduce old CORS values.

## 6. Deployment Process (Step-by-Step)

### 6.1 Install dependencies

From the repo root:

```bash
npm install
```

This repo’s root `package.json` installs the API and worker dependencies via a `postinstall` hook.

### 6.2 Validate and build

```bash
sam validate -t template.yaml
sam build -t template.yaml
```

On Windows, you can use:

```powershell
make verify
```

### 6.3 Deploy (interactive)

For first-time setup, interactive deploy is usually best:

```bash
sam deploy --guided --profile <AWS_PROFILE> --region us-east-1
```

Key choices:

- Stack name: `serverless-contact` (matches `samconfig.toml` default)
- Capabilities: `CAPABILITY_IAM` (the stack creates IAM roles for Lambdas)
- Artifact bucket: allow SAM to manage unless you need a dedicated bucket

### 6.4 Deploy (non-interactive)

Once configured, deploy without prompts:

```bash
sam deploy --profile <AWS_PROFILE> --region us-east-1
```

If you suspect the build output is stale, deploy explicitly using the source template:

```bash
sam deploy -t template.yaml --profile <AWS_PROFILE> --region us-east-1
```

### Managed S3 bucket behavior

If `resolve_s3=true` (see `samconfig.toml`), SAM will use (and if necessary create) a managed artifact bucket with a name like:

`aws-sam-cli-managed-default-samclisourcebucket-<suffix>`

This bucket stores packaged Lambda artifacts and transformed templates.

> **Important**
> The deployer identity needs S3 permissions for artifact upload (and possibly bucket creation the first time SAM runs in an account/region).

Optional hardening (recommended, but not required): enforce default bucket encryption.

This repo includes `s3-encryption.json`:

```bash
aws s3api put-bucket-encryption \
  --bucket <sam-artifact-bucket-name> \
  --server-side-encryption-configuration file://s3-encryption.json \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

### CloudFormation stack lifecycle (what to expect)

SAM uses CloudFormation. You will commonly see:

- `CREATE_IN_PROGRESS` → `CREATE_COMPLETE`
- `UPDATE_IN_PROGRESS` → `UPDATE_COMPLETE`

When failures occur, you may see:

- `ROLLBACK_IN_PROGRESS` → `ROLLBACK_COMPLETE`
- `ROLLBACK_FAILED`
- `DELETE_FAILED`

Understanding these states is critical for troubleshooting (see section 7).

### Expected outputs and how to read them

After a successful deploy, retrieve stack outputs:

```bash
aws cloudformation describe-stacks \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1 \
  --query 'Stacks[0].Outputs'
```

Look for:

- `ApiEndpoint` (HTTP API URL)
- DynamoDB table names
- SQS queue/DLQ URLs

## 7. Common Errors & How to Fix Them

This section is intentionally practical. Use it as a checklist when deployments go sideways.

### 7.1 IAM permission errors (CreateRole, TagResource, DeleteRolePolicy)

Symptoms:

- CloudFormation events show `AccessDenied` during resource creation.
- Errors mention IAM role creation or policy attachment/deletion.

Typical causes:

- Deployer policy missing `iam:CreateRole`, `iam:AttachRolePolicy`, `iam:PutRolePolicy`.
- Deployer policy missing tag/untag permissions (see section 3).
- Rollback fails because the deployer can create but cannot delete/detach policies (e.g., `iam:DeleteRolePolicy`, `iam:DetachRolePolicy`, `iam:DeleteRole`).

How to diagnose:

```bash
aws cloudformation describe-stack-events \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1 \
  --max-items 50
```

Fix:

- Update the deployer policy to include the missing action(s), then retry deployment.

> **Lesson learned**
> Rollbacks delete resources. Your deployer policy must allow both create and delete paths, or you can get stuck in `ROLLBACK_FAILED` / `DELETE_FAILED`.

### 7.2 `ROLLBACK_FAILED` and `DELETE_FAILED` (what they mean)

These states mean CloudFormation couldn’t fully unwind after a failure.

Common causes in real-world SAM stacks:

- A resource was partially created and then became “not found” during rollback.
- A deletion action requires permissions the deployer doesn’t have.
- Dependencies prevent deletion (e.g., event source mappings, policies, or retained resources).

Fix patterns:

1) Inspect stack events for the exact resource that failed to delete.
2) Fix permissions (often IAM delete/detach or tagging).
3) Retry deletion:

```bash
aws cloudformation delete-stack \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

4) If a stack is stuck, consider retaining problematic resources:

```bash
aws cloudformation delete-stack \
  --stack-name serverless-contact \
  --retain-resources <LogicalResourceId> \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

Use retention sparingly—retained resources become “orphans” you must manage manually.

### 7.3 “Resource does not exist but cannot be deleted”

This often appears as a rollback/delete failure where the AWS service says a resource is already gone, but CloudFormation still expects to delete it.

What to do:

- Confirm the stack event shows which logical resource is causing the issue.
- If it is safe, re-run delete; sometimes eventual consistency resolves it.
- If it persists, use retention for that resource and delete the rest of the stack, then clean up the orphaned resource manually (or accept the orphan if it truly does not exist).

### 7.4 API Gateway duplicated allow-headers (CORS) error

Symptom:

```
Duplicated values are not allowed in allow-headers
```

Cause:

- The CORS `AllowHeaders` list contains duplicates by case (API Gateway treats them case-insensitively).

Fix:

- Remove the duplicated header value (keep a single normalized form).
- Rebuild and redeploy:

```bash
sam build -t template.yaml
sam deploy -t template.yaml --profile <AWS_PROFILE> --region us-east-1
```

> **Lesson learned**
> A stale `.aws-sam/build/template.yaml` can keep old CORS values even after you edit `template.yaml`. Always rebuild after CORS changes, or deploy with `-t template.yaml`.

### 7.5 Region consistency issues

Symptom:

- Deploy appears to “work”, but you can’t find resources in the console.
- You see the stack in one region but are inspecting another.

Fix:

- Always pass `--region us-east-1` during setup and debugging.
- Check your profile’s default region (`~/.aws/config`).

## 8. Post-Deployment Verification

### 8.1 Test the API endpoint

Get the API URL from stack outputs (`ApiEndpoint`) and run:

```bash
curl -sS -i "<ApiEndpoint>/health"
```

Expected: `200` with `{ "ok": true }`.

### 8.2 Test `/contact`

```bash
curl -sS -i -X POST "<ApiEndpoint>/contact" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: deployment-guide-test-1" \
  -d '{"name":"Ada Lovelace","email":"ada@example.com","message":"Hello from deployment guide"}'
```

Expected: `202 Accepted` with a response body containing a `messageId` and correlation/idempotency metadata.

> **Warning**
> The `messages` DynamoDB table stores contact messages (PII) at rest. Avoid using real customer data in early verification.

### 8.3 Testing idempotency

Re-run the same request with the same `Idempotency-Key`. Expect a safe duplicate response (`202` with a `duplicate: true`-style signal, depending on implementation).

### 8.4 Verify SQS and DLQ behavior

The asynchronous path is:

EventBridge → SQS queue → worker Lambda

Checks:

- `ContactEventsQueue` exists and has an event source mapping attached to the worker.
- `ContactEventsDLQ` exists and is configured as the queue DLQ (`maxReceiveCount = 5`).

Useful CLI commands:

```bash
aws sqs get-queue-attributes \
  --queue-url "<ContactEventsQueueUrl>" \
  --attribute-names All \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

### 8.5 DynamoDB sanity checks

Validate tables exist and TTL is enabled:

```bash
aws dynamodb describe-table --table-name "<ContactMessagesTableName>" --profile <AWS_PROFILE> --region us-east-1
aws dynamodb describe-table --table-name "<IdempotencyTableName>" --profile <AWS_PROFILE> --region us-east-1
aws dynamodb describe-table --table-name "<ProcessingStateTableName>" --profile <AWS_PROFILE> --region us-east-1
```

### 8.6 CloudWatch dashboards and alarms

After deployment, verify:

- Dashboard exists: `${StackName}-dashboard`
- Alarms exist for worker errors, DLQ visible messages, and EventBridge publish failures

CloudWatch dashboards can take a minute to show metrics after first traffic.

## 9. Operational Notes

### How to redeploy safely

Recommended deployment loop:

```bash
sam validate -t template.yaml
sam build -t template.yaml
sam deploy -t template.yaml --profile <AWS_PROFILE> --region us-east-1
```

On Windows, `make verify` is a good pre-deploy gate.

### How to delete the stack cleanly

```bash
sam delete --stack-name serverless-contact --profile <AWS_PROFILE> --region us-east-1
```

If you used a manually created artifact bucket, do not forget to empty it before deleting (CloudFormation cannot delete non-empty buckets).

### How to avoid IAM and CORS traps

- Treat deployer permissions as a first-class artifact: review and iterate when errors happen.
- Ensure deployer can delete what it creates (especially IAM and tagging).
- Normalize CORS headers to a single casing and avoid duplicates.
- Rebuild after template changes, or deploy with `-t template.yaml` to avoid stale build artifacts.

### What to change for production hardening (recommendations)

These are recommendations (not required for dev/test deployments):

- Tighten `CorsAllowedOrigins` to your production domains (never `*`).
- Use a dedicated artifact bucket with default encryption and lifecycle policies.
- Add alarms/notifications wiring (SNS/PagerDuty/etc.) to make alarms actionable.
- Consider AWS WAF on the API (rate limiting and abuse mitigation).
- Consider KMS customer-managed keys for sensitive data at rest (DynamoDB, logs, artifact bucket).

## 10. Lessons Learned

### What went wrong initially

- Deployment failures due to missing IAM actions that were easy to overlook (especially tagging and IAM delete/detach operations used during rollbacks).
- CloudFormation stacks stuck in rollback/delete states, requiring careful event inspection and sometimes manual cleanup.
- API Gateway v2 rejecting CORS configuration due to duplicated `AllowHeaders` values differing only by case.
- Confusion caused by region drift (deploying in one region and troubleshooting in another).

### Why those failures happened

- SAM/CloudFormation deployments touch many AWS services; “least privilege” requires enumerating a broad set of actions, including cleanup paths.
- AWS resource tagging is implemented per-service; lacking tag permissions can fail otherwise-valid deployments.
- API Gateway v2 treats header names case-insensitively for CORS validation.
- AWS consoles are region-scoped; consistent region usage is mandatory for reliable operations.

### What architectural decisions were made as a result

- Normalize and validate CORS headers in `template.yaml` to avoid duplicate allow-headers.
- Treat deployer IAM permissions as a deliverable, not an afterthought.
- Prefer explicit region flags and profiles during early setup to prevent drift.

### Best practices distilled from this experience

- Always read CloudFormation stack events; they tell you *exactly* which API call failed.
- Ensure deployer permissions cover both create *and* delete/rollback workflows.
- Rebuild after template changes (especially CORS changes) to avoid stale build artifacts.
- Keep admin and deployer responsibilities separate so least-privilege remains enforceable and debuggable.
