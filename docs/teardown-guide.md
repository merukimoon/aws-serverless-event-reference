File: docs/teardown-guide.md

# Serverless Contact: Safe Teardown (Full Deletion) Guide

This guide explains how to safely delete the `serverless-contact` AWS resources created by AWS SAM and CloudFormation, with special focus on real-world failure modes encountered in this project: `DELETE_FAILED` stacks, IAM permission limitations for deployer users, orphaned/partially-created IAM roles, and “resource not found” inconsistencies that still block CloudFormation.

## 1. Introduction

### Purpose of this document

Use this document when you need to **remove the deployed application** and **stop ongoing charges** in a dev/test environment, or when you need to reset a broken stack state cleanly before redeploying.

### When and why you would delete the stack

Common reasons to delete:

- You are decommissioning a dev/test environment.
- You want to reset the stack after iterative deployment failures (e.g., CORS validation errors).
- You are rotating to a new stack name or region and want to prevent surprise costs.
- You are cleaning up resources that were partially created during failed deployments.

### What “full deletion” means in AWS

In AWS, “full deletion” is not always synonymous with “delete the CloudFormation stack”. For this project, full deletion typically means:

- The CloudFormation stack is deleted (or no longer exists).
- No “billable leftovers” remain (queues, tables, dashboards/alarms, retained resources).
- Lambda-created CloudWatch log groups are removed (CloudFormation usually does not remove them unless explicitly managed).
- The SAM managed artifact bucket is handled according to your policy (often retained globally, sometimes deleted for cost/cleanliness).

> **Warning (data loss is permanent)**
> Deleting this stack removes DynamoDB tables and queued messages. If you need to preserve data, back it up before deleting (see section 3).

## 2. High-Level Deletion Strategy

### Why CloudFormation is the primary source of truth

This application is deployed as a CloudFormation stack via SAM. CloudFormation tracks dependencies and will attempt to delete resources in the correct order (for example, removing Lambda event source mappings before deleting the SQS queue).

### Difference between deleting resources manually vs deleting the stack

- **Deleting the stack** asks CloudFormation to delete the resources it created.
- **Deleting resources manually** changes reality out-of-band and can leave CloudFormation in a broken state (for example: “resource does not exist but is still referenced”), making teardown harder.

### Why deleting individual resources first is usually a mistake

Manual pre-deletion often causes:

- `DELETE_FAILED` because CloudFormation can’t find a resource it expects to delete.
- Orphaned IAM roles/policies that are hard to discover later.
- Confusing partial-cleanup where charges continue (e.g., log groups and S3 buckets remain).

The recommended strategy is:

1) Delete the stack via SAM/CloudFormation first.
2) Only then delete leftover “out of stack” resources (log groups, artifact buckets, retained resources).

## 3. Pre-Deletion Checklist

### Confirm AWS account and region

Before running any destructive command, confirm you are in the correct account and region:

```bash
aws sts get-caller-identity --profile <AWS_PROFILE> --region us-east-1
aws configure get region --profile <AWS_PROFILE>
```

If you omit `--region`, you may delete the wrong stack in the wrong region (or think it doesn’t exist).

### Verify which stack will be deleted

List stacks and confirm the stack name:

```bash
aws cloudformation list-stacks \
  --profile <AWS_PROFILE> \
  --region us-east-1 \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE UPDATE_ROLLBACK_COMPLETE DELETE_FAILED \
  --query 'StackSummaries[?StackName==`serverless-contact`]'
```

Inspect stack resources (helps you reason about what you’re about to delete):

```bash
aws cloudformation list-stack-resources \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

### Understand what data will be lost

This stack includes DynamoDB tables and SQS queues. Deleting them removes:

- **ContactMessagesTable** contents (includes PII at rest).
- **IdempotencyTable** contents.
- **ProcessingStateTable** contents (no PII, but important for worker semantics).
- Messages in the SQS queue and DLQ.

If you must preserve data:

- Export DynamoDB data (e.g., via DynamoDB export-to-S3 or a custom backup workflow).
- Drain SQS/DLQ (or capture message bodies for debugging) before deletion.

> **Warning**
> TTL does not protect you here. Stack deletion is immediate and does not wait for TTL expiration.

### Cost considerations

Even dev/test stacks can accrue charges (small, but non-zero). Typical cost drivers:

- DynamoDB (PAY_PER_REQUEST + storage)
- CloudWatch alarms and dashboards (alarms can incur charges depending on usage)
- CloudWatch Logs storage (log groups frequently outlive the stack)
- S3 artifact bucket storage (SAM managed bucket)

If you are deleting to stop charges, plan to verify **all leftovers** (see sections 8 and 9).

## 4. Standard Deletion (Happy Path)

### Deleting the stack using AWS SAM

Preferred for most users because it does the right CloudFormation calls:

```bash
sam delete \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

If prompted, confirm deletion.

What SAM does (conceptually):

- Calls CloudFormation to delete the application stack.
- Waits for deletion to complete.

### Deleting the stack using AWS CLI (CloudFormation)

Use this when you want a direct CloudFormation workflow:

```bash
aws cloudformation delete-stack \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

Then monitor events:

```bash
aws cloudformation describe-stack-events \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1 \
  --max-items 50
```

### Expected stack states

Typical states during successful deletion:

- `DELETE_IN_PROGRESS` (CloudFormation is deleting resources)
- stack disappears from `describe-stacks` once deletion is complete

If deletion fails, you’ll see:

- `DELETE_FAILED` (see section 5)

### How long deletion usually takes

Typical deletion time is minutes, not seconds. It depends on:

- IAM propagation delays
- SQS/queue policy teardown
- EventBridge rule/target cleanup
- DynamoDB table deletion

If it runs for “too long,” check CloudFormation events rather than retrying immediately.

## 5. Handling Failed Deletions

This is the critical section for real-world teardown. When deletion fails, the key is to **identify the single blocking resource** and fix the root cause.

### What `DELETE_FAILED` means

`DELETE_FAILED` means CloudFormation attempted to delete at least one resource but could not. The stack remains and continues to be referenced by CloudFormation.

Common reasons in this project’s lifecycle:

- The deployer user cannot delete IAM roles/policies created during deployment.
- A resource was partially created and now “does not exist,” but CloudFormation still references it.
- Rollback remnants (after a failed create) left inconsistent resource state.

### `ROLLBACK_FAILED` remnants

If the stack previously failed to create and rolled back, it can remain in a broken state where:

- Some resources were created successfully.
- Some resources failed creation.
- CloudFormation rollback partially deleted resources but got stuck (often due to permissions).

Teardown should still start by inspecting the stack’s events to find the blocker.

### IAM roles that block deletion

Lambda functions are created with IAM roles. If the deployer lacks permissions like:

- `iam:DetachRolePolicy`
- `iam:DeleteRolePolicy`
- `iam:DeleteRole`
- and sometimes tag/untag permissions

CloudFormation may be unable to delete the roles, causing `DELETE_FAILED`.

This is common and expected when using a restricted deployer user.

### Resources that no longer exist but still block the stack

You may see errors like:

- “Resource does not exist” during delete.
- “NotFound” from the underlying service, while CloudFormation still expects to manage the resource.

This often happens when:

- A resource was manually deleted.
- A previous rollback partially deleted it.
- Eventual consistency caused CloudFormation to attempt to delete something already gone.

The fix depends on which resource is missing; see section 6 for force/retain strategies.

### How to read CloudFormation stack events

CloudFormation events are the ground truth. Always start here:

```bash
aws cloudformation describe-stack-events \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1 \
  --max-items 100
```

What to look for:

- `ResourceStatus: DELETE_FAILED`
- `ResourceStatusReason` that includes an AWS service error
- The `LogicalResourceId` (this is the resource name in `template.yaml`)

### How to identify the exact blocking resource

Once you identify a `DELETE_FAILED` resource:

1) Map `LogicalResourceId` back to `template.yaml`.
2) Decide whether the failure is:
   - **Permissions** (AccessDenied) → policy/admin fix
   - **Missing physical resource** (NotFound) → retain/force delete path
   - **Dependency** (still attached/in use) → detach/delete dependency, then retry

Then retry deletion:

```bash
aws cloudformation delete-stack \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

## 6. Force Deletion Scenarios

### When Force Delete is appropriate

Force delete is appropriate when:

- The stack is stuck in `DELETE_FAILED`.
- You have confirmed the blocking resource cannot be deleted by CloudFormation due to inconsistency (for example, a “missing” resource that CloudFormation still references).
- You understand and accept that force deletion may leave orphaned resources that you must clean up manually.

### When Force Delete is NOT appropriate

Avoid force delete when:

- The stack is still actively deleting (`DELETE_IN_PROGRESS`) and you just need to wait.
- The problem is clearly IAM permissions and can be resolved cleanly by granting the required delete permissions.
- You have production data you must preserve and you have not completed backups.

### What “Retain resource” means

Retaining a resource tells CloudFormation:

- “Stop managing this resource as part of stack deletion.”
- The resource will remain in the account and must be cleaned up manually later.

This can be a safe escape hatch when a single resource is blocking deletion and you want the rest of the stack gone.

CLI retention example:

```bash
aws cloudformation delete-stack \
  --stack-name serverless-contact \
  --retain-resources <LogicalResourceId> \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

Use retention sparingly. It is easy to “forget” retained resources and keep paying for them.

### How to safely use Force Delete in the AWS Console

Console is often the most practical tool for force deletion when the stack is stuck.

1) Open CloudFormation in `us-east-1`.
2) Select the `serverless-contact` stack.
3) Open the **Events** tab; confirm the blocking `DELETE_FAILED` resource(s).
4) Choose **Delete** and select the **force delete** option when offered.
5) After deletion finishes, immediately proceed to post-deletion verification (section 8) to remove orphans.

> **Warning**
> Force delete can leave IAM roles, log groups, or S3 buckets behind. Treat it as “delete stack metadata + best-effort cleanup,” not guaranteed full deletion.

### Why this is sometimes the only correct solution

In certain failure modes, CloudFormation’s internal resource tracking is the blocker:

- A resource no longer exists physically, but CloudFormation still references it.
- Deletion cannot proceed cleanly because the service returns NotFound/404 in a way CloudFormation doesn’t accept as success.

In those cases, force delete is a pragmatic way to unblock progress, as long as you follow up with manual cleanup.

## 7. IAM-Specific Pitfalls

### Why deployer users often cannot delete IAM resources

Least-privilege deployer policies are frequently scoped to “create/update” but not “delete/detach,” or are missing tag/untag permissions needed during deletion.

CloudFormation stack deletion is not “just delete resources.” It performs many IAM operations, including detaching managed policies and deleting inline policies.

### When admin intervention is required

Admin intervention is usually required when:

- The deployer policy intentionally prohibits IAM deletion actions.
- The deployer can create roles but cannot delete/detach them during rollback/deletion.
- Orphaned roles exist and cannot be modified by the deployer.

### How to safely clean up orphaned IAM roles

If an IAM role is orphaned (stack is gone or force-deleted, but the role remains):

1) Identify the role (CloudFormation events and the IAM console are the easiest sources).
2) Confirm it is not used by any remaining Lambda functions.
3) Detach managed policies and delete inline policies.
4) Delete the role.

> **Warning**
> Only delete roles you are confident belong to this stack. In shared accounts, role names can collide or be reused across projects.

### Why this is expected behavior, not a misconfiguration

This is a design reality:

- CloudFormation uses the caller’s permissions.
- If an organization wants deployers to be non-admin, IAM deletion will often require admin approval.

Plan for this operationally: have a documented “admin assist” process for teardown failures.

## 8. Post-Deletion Verification

### Verify the stack no longer exists

```bash
aws cloudformation describe-stacks \
  --stack-name serverless-contact \
  --profile <AWS_PROFILE> \
  --region us-east-1
```

Expected: an error that the stack does not exist (once fully deleted).

### Check for leftover resources (common culprits)

Even after stack deletion, verify the following:

#### S3 buckets (SAM artifact bucket)

The SAM managed artifact bucket is typically **not** part of your application stack. It can remain after deleting `serverless-contact`.

If you want to remove it:

1) Identify the bucket name (often shown in `sam deploy` output as “Managed S3 bucket: …”).
2) Empty the bucket (required before deletion).
3) Delete the bucket.

> **Warning**
> The SAM managed bucket may be shared by multiple SAM apps in the same account/region. Deleting it can break future SAM deploys until it is recreated.

#### CloudWatch alarms and dashboards

These are in the stack and should delete with it, but verify they are gone:

- Dashboard: `${StackName}-dashboard`
- Alarms: worker errors, DLQ visible messages, EventBridge publish failed

If the stack is force-deleted, confirm no orphans remain.

#### CloudWatch log groups (often left behind)

Lambda log groups are commonly **not** deleted with the stack. Verify and delete if appropriate:

- `/aws/lambda/serverless-contact-api`
- `/aws/lambda/serverless-contact-worker`

Deleting log groups reduces storage costs and removes lingering operational noise.

#### DynamoDB tables

Confirm tables are gone (or retained, if you intentionally retained them):

```bash
aws dynamodb list-tables --profile <AWS_PROFILE> --region us-east-1
```

If retained, delete them explicitly once you are sure data is no longer needed.

#### SQS queues and DLQ

Confirm the queue and DLQ are gone:

```bash
aws sqs list-queues --profile <AWS_PROFILE> --region us-east-1
```

If retained or orphaned, delete them manually after confirming nothing depends on them.

## 9. Cost Safety Confirmation

### Confirm billing impact is zero (practical approach)

There is no single “zero cost” button, but you can reduce risk with:

- Confirm no DynamoDB tables remain for this project.
- Confirm no SQS queues remain for this project.
- Confirm no S3 buckets remain that contain only this project’s artifacts (or apply lifecycle rules).
- Confirm CloudWatch log groups have been deleted or have retention set appropriately.

### Recommended AWS Budgets setup (recommendation)

For dev/test accounts:

- Create an AWS Budget for monthly spend.
- Add alerts at low thresholds (e.g., $5 / $10) to catch forgotten resources early.

### Final sanity checks

- CloudFormation: stack does not exist.
- DynamoDB: project tables not present.
- SQS: project queues not present.
- CloudWatch: alarms/dashboards removed; log groups reviewed.
- S3: artifact bucket decision documented (kept vs deleted).

## 10. Lessons Learned

### Why teardown is harder than deploy

Deploy typically fails “fast” and locally visible. Teardown is harder because:

- Deletion includes cleanup paths (IAM detach/delete) that are easy to miss in least-privilege policies.
- CloudFormation must reconcile dependencies and eventual consistency.
- Force delete/retain options trade correctness for progress and require manual cleanup discipline.

### What this project taught about CloudFormation lifecycle

- CloudFormation events are the authoritative debugging surface; use them first.
- `DELETE_FAILED` and `ROLLBACK_FAILED` are common in real environments with restricted deployers.
- “Resource not found” can block deletion even though the resource is already gone, due to how CloudFormation interprets service errors.

### Best practices to avoid painful deletions in the future

- Ensure deployer policies include delete/detach actions for resources they create (or document the admin assist path).
- Avoid manual deletion of stack-managed resources unless you are intentionally breaking CloudFormation’s model.
- Normalize and validate “fragile” configuration (like CORS headers) early to reduce failed creates that lead to rollback complications.
- After force delete, immediately run a structured “orphan sweep” to prevent lingering costs.
