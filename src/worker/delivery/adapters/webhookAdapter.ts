import type { DeliveryAdapter, DeliveryJob, DeliveryResult } from "../types";

type Env = Readonly<{
  SIMULATE_DELIVERY_FAILURE?: string;
  FAILURE_MODE?: string;
}>;
type Logger = Pick<Console, "log" | "warn">;

const nowIso = () => new Date().toISOString();

const shouldSimulateFailure = (env: Env): boolean =>
  (env.SIMULATE_DELIVERY_FAILURE ?? "false").toLowerCase() === "true";

const failureMode = (env: Env): "transient" | "permanent" =>
  (env.FAILURE_MODE ?? "transient").toLowerCase() === "permanent" ? "permanent" : "transient";

export const createWebhookAdapter = (env: Env, logger: Logger = console): DeliveryAdapter => ({
  async send(job: DeliveryJob): Promise<DeliveryResult> {
    if (shouldSimulateFailure(env)) {
      if (failureMode(env) === "transient") throw new Error("Simulated transient webhook delivery failure");
      return { success: false, permanentFailure: true };
    }

    logger.log(
      JSON.stringify({
        level: "info",
        ts: nowIso(),
        service: "serverless-contact",
        component: "worker",
        msg: "delivery_would_send_webhook",
        messageId: job.messageId,
        correlationId: job.correlationId,
        receivedAt: job.receivedAt,
      })
    );
    return { success: true };
  },
});
