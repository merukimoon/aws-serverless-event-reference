import type { ContactSubmitted } from "../domain/contactSubmitted";
import type { DeliveryAdapter, DeliveryJob, DeliveryTarget } from "./types";
import { createEmailAdapter } from "./adapters/emailAdapter";
import { createSlackAdapter } from "./adapters/slackAdapter";
import { createWebhookAdapter } from "./adapters/webhookAdapter";
import {
  createDeliveryIdempotencyStore,
  type DeliveryIdempotencyStore,
} from "../idempotency/store";

type Env = Readonly<{
  DELIVERY_TARGETS?: string;
  SIMULATE_DELIVERY_FAILURE?: string;
  FAILURE_MODE?: string;
  MESSAGE_TTL_SECONDS?: string;
  IDEMPOTENCY_TABLE?: string;
  IS_LOCAL?: string;
  AWS_SAM_LOCAL?: string;
}>;
type Logger = Pick<Console, "log" | "warn">;

const nowIso = () => new Date().toISOString();

const logJson = (
  logger: Logger,
  level: "info" | "warn",
  obj: Record<string, unknown>
) => {
  const line = {
    level,
    ts: nowIso(),
    service: "serverless-contact",
    component: "worker",
    ...obj,
  };
  if (level === "info") logger.log(JSON.stringify(line));
  else logger.warn(JSON.stringify(line));
};

const envInt = (env: Env, key: keyof Env, fallback: number): number => {
  const raw = String(env[key] ?? "").trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
};

const parseTargets = (raw: string | undefined): DeliveryTarget[] => {
  const value = (raw ?? "").trim();
  const parts = value.length > 0 ? value.split(",") : ["email"];

  const targets: DeliveryTarget[] = [];
  for (const part of parts) {
    const t = part.trim();
    if (t.length === 0) continue;
    if (t === "email" || t === "slack" || t === "webhook") targets.push(t);
    else throw new Error(`Unknown delivery target: ${t}`);
  }

  if (targets.length === 0) return ["email"];
  return targets;
};

const defaultAdapters = (
  env: Env,
  logger: Logger
): Record<DeliveryTarget, DeliveryAdapter> => ({
  email: createEmailAdapter(env, logger),
  slack: createSlackAdapter(env, logger),
  webhook: createWebhookAdapter(env, logger),
});

export type DeliveryOrchestratorDeps = Readonly<{
  env?: Env;
  adapters?: Partial<Record<DeliveryTarget, DeliveryAdapter>>;
  logger?: Logger;
  idempotency?: DeliveryIdempotencyStore;
}>;

export const deliverContactSubmitted = async (
  contact: ContactSubmitted,
  deps: DeliveryOrchestratorDeps = {}
): Promise<void> => {
  const env: Env = deps.env ?? (process.env as unknown as Env);
  const logger = deps.logger ?? console;
  const idempotency = deps.idempotency ?? createDeliveryIdempotencyStore(env);

  const adapters = {
    ...defaultAdapters(env, logger),
    ...(deps.adapters ?? {}),
  } as Record<DeliveryTarget, DeliveryAdapter>;

  const targets = parseTargets(env.DELIVERY_TARGETS);
  const job: DeliveryJob = {
    messageId: contact.messageId,
    correlationId: contact.correlationId,
    receivedAt: contact.receivedAt,
  };

  const ttlSeconds = envInt(env, "MESSAGE_TTL_SECONDS", 7 * 24 * 60 * 60);

  for (const target of targets) {
    const adapter = adapters[target];
    if (!adapter) throw new Error(`Missing adapter for target: ${target}`);

    const pk = `worker#${job.messageId}#${target}`;
    const acquired = await idempotency.acquire(
      {
        pk,
        messageId: job.messageId,
        correlationId: job.correlationId,
        target,
      },
      ttlSeconds
    );

    if (acquired.kind === "duplicate") {
      logJson(logger, "info", {
        msg: "duplicate_delivery_skipped",
        target,
        messageId: job.messageId,
        correlationId: job.correlationId,
      });
      continue;
    }
    if (acquired.kind === "permanent_failure") {
      logJson(logger, "info", {
        msg: "delivery_already_permanently_failed_skipped",
        target,
        messageId: job.messageId,
        correlationId: job.correlationId,
      });
      continue;
    }
    if (acquired.kind === "in_progress") {
      logJson(logger, "warn", {
        msg: "delivery_in_progress_skipped",
        target,
        messageId: job.messageId,
        correlationId: job.correlationId,
        startedAt: acquired.startedAt,
      });
      throw new Error(`Delivery already in progress for target: ${target}`);
    }
    if (typeof acquired.previousStartedAt === "number") {
      logJson(logger, "warn", {
        msg: "stale_lock_reacquired",
        target,
        messageId: job.messageId,
        correlationId: job.correlationId,
        previousStartedAt: acquired.previousStartedAt,
      });
    }

    try {
      const result = await adapter.send(job);
      if (result.success) {
        await idempotency.markSuccess(pk, ttlSeconds);
        continue;
      }
      if (result.permanentFailure) {
        await idempotency.markPermanentFailure(pk, ttlSeconds);
        logJson(logger, "warn", {
          msg: "delivery_permanent_failure",
          target,
          messageId: job.messageId,
          correlationId: job.correlationId,
        });
        continue;
      }

      throw new Error(`Delivery failed without permanence signal for target: ${target}`);
    } catch (err) {
      await idempotency.markTransientFailure(pk, ttlSeconds, err);
      logJson(logger, "warn", {
        msg: "delivery_transient_failure",
        target,
        messageId: job.messageId,
        correlationId: job.correlationId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }
};
