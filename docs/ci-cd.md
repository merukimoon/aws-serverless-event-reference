# CI/CD (GitHub Actions + AWS OIDC)

This repo ships three GitHub Actions workflows:

- `PR` (`.github/workflows/pr.yml`): runs `npm ci` + `npm run verify` on pull requests.
- `Deploy Dev` (`.github/workflows/deploy-dev.yml`): auto-deploys to the **dev** stack on pushes to `main`, then runs a fast smoke test.
- `Deploy Prod` (`.github/workflows/deploy-prod.yml`): manual deploy to the **prod** stack via `workflow_dispatch`, gated by GitHub Environment approval, then runs the same smoke test.

## 1) PR checks flow

Trigger: `pull_request` targeting `main`

Steps:

1. Install Node.js 20 and SAM CLI
2. `npm ci`
3. `npm run verify` (tests, typecheck, `sam validate`, `sam build`)

## 2) Dev auto-deploy flow

Trigger: `push` to `main`

Steps:

1. `npm ci` + `npm run verify` (no AWS credentials required)
2. Assume the **dev** AWS role using GitHub OIDC
3. `sam deploy --config-env dev --template-file .aws-sam/build/template.yaml` (non-guided; no prompts)
4. Read `ApiEndpoint` from CloudFormation outputs
5. Run `scripts/smoke-test.ps1` against that endpoint

Concurrency:

- Only one dev deploy runs at a time (`concurrency.group: deploy-dev`).

## 3) Prod manual deploy flow (with approval)

Trigger: GitHub Actions → **Run workflow** (`workflow_dispatch`)

Requirements:

- Create a GitHub Environment named `prod` and configure required reviewers (approval gate).

Steps:

1. `npm ci` + `npm run verify`
2. Assume the **prod** AWS role using GitHub OIDC
3. `sam deploy --config-env prod --template-file .aws-sam/build/template.yaml`
4. Fetch `ApiEndpoint`
5. Run `scripts/smoke-test.ps1`

Concurrency:

- Prod deploys are serialized (`concurrency.group: deploy-prod`).

## 4) AWS OIDC setup (required)

### 4.1 Create the GitHub OIDC provider (one-time per AWS account)

Create an IAM OIDC provider:

- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

### 4.2 Create two IAM roles

Create one role per environment:

- `serverless-contact-gha-dev`
- `serverless-contact-gha-prod`

Each role must:

- Trust the GitHub OIDC provider.
- Have permissions to deploy this SAM stack (CloudFormation, IAM, Lambda, S3 artifacts, DynamoDB, EventBridge, SQS, CloudWatch, tagging).

Tip: this repo’s IAM permission pitfalls and deployer guidance are documented in `docs/deployment-guide.md`.

#### Example trust policy (dev)

Restrict the role to your repo and the `main` branch:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:<OWNER>/<REPO>:ref:refs/heads/main"
        }
      }
    }
  ]
}
```

#### Example trust policy (prod)

When the workflow job uses a GitHub Environment (`environment: prod`), you can restrict by environment:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        },
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:<OWNER>/<REPO>:environment:prod"
        }
      }
    }
  ]
}
```

## 5) GitHub configuration (required)

Create GitHub Actions repository variables:

- `AWS_REGION` (example: `us-east-1`)
- `AWS_ROLE_ARN_DEV` (role ARN to assume for dev deployments)
- `AWS_ROLE_ARN_PROD` (role ARN to assume for prod deployments)

## 6) SAM config profiles (dev + prod)

`samconfig.toml` includes:

- `dev` → stack name `serverless-contact-dev`
- `prod` → stack name `serverless-contact-prod`

Each environment defines `parameter_overrides` and is intended to run non-guided in CI:

- `sam deploy --config-env dev --template-file .aws-sam/build/template.yaml`
- `sam deploy --config-env prod --template-file .aws-sam/build/template.yaml`

Note: `CorsAllowedOrigins` in the `prod` config is a placeholder. Set it to your real frontend origin(s) before deploying production.

## 7) Smoke test

The workflows run `scripts/smoke-test.ps1`, which performs:

1. `GET /health` → must return `200` and `{ "ok": true }`
2. `POST /contact` twice with the same `Idempotency-Key` → must return `202`, and the second response must be marked as `duplicate` and reference the same `messageId`

Run locally (PowerShell 7 recommended):

```powershell
pwsh -File scripts/smoke-test.ps1 -BaseUrl "https://<api-id>.execute-api.<region>.amazonaws.com"
```
