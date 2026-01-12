import { describe, expect, it, vi } from "vitest";
import { deliverContactSubmitted } from "../../delivery/orchestrator";
import type { DeliveryAdapter, DeliveryJob } from "../../delivery/types";
import {
  createInMemoryDeliveryIdempotencyStoreForTests,
  type DeliveryIdempotencyStore,
} from "../../idempotency/store";

const contact = {
  messageId: "msg-1",
  correlationId: "corr-1",
  receivedAt: "2026-01-02T12:00:00Z",
} as const;

const makeAdapter = (impl: (job: DeliveryJob) => any): DeliveryAdapter => ({
  send: vi.fn(async (job) => impl(job)),
});

const makeStore = (): DeliveryIdempotencyStore => {
  const items = new Map<
    string,
    { status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED_TRANSIENT" | "PERMANENT_FAILURE" }
  >();
  return {
    async acquire(key) {
      const existing = items.get(key.pk);
      if (!existing) {
        items.set(key.pk, { status: "IN_PROGRESS" });
        return { kind: "acquired" as const };
      }
      if (existing.status === "SUCCEEDED") {
        return { kind: "duplicate" as const };
      }
      if (existing.status === "PERMANENT_FAILURE") {
        return { kind: "permanent_failure" as const };
      }
      if (existing.status === "FAILED_TRANSIENT") {
        items.set(key.pk, { status: "IN_PROGRESS" });
        return { kind: "acquired" as const };
      }
      return { kind: "in_progress" as const, startedAt: 0 };
    },
    async markSuccess(pk) {
      items.set(pk, { status: "SUCCEEDED" });
    },
    async markPermanentFailure(pk) {
      items.set(pk, { status: "PERMANENT_FAILURE" });
    },
    async markTransientFailure(pk) {
      items.set(pk, { status: "FAILED_TRANSIENT" });
    },
  };
};

describe("deliverContactSubmitted", () => {
  it("delivers to a single target successfully", async () => {
    const store = makeStore();
    const email = makeAdapter(() => ({ success: true }));
    await deliverContactSubmitted(contact, {
      env: { DELIVERY_TARGETS: "email" },
      adapters: { email },
      logger: { log: vi.fn(), warn: vi.fn() },
      idempotency: store,
    });
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it("delivers to multiple targets successfully (sequential)", async () => {
    const store = makeStore();
    const order: string[] = [];
    const email = makeAdapter(() => {
      order.push("email");
      return { success: true };
    });
    const slack = makeAdapter(() => {
      order.push("slack");
      return { success: true };
    });
    const webhook = makeAdapter(() => {
      order.push("webhook");
      return { success: true };
    });

    await deliverContactSubmitted(contact, {
      env: { DELIVERY_TARGETS: "email,slack,webhook" },
      adapters: { email, slack, webhook },
      logger: { log: vi.fn(), warn: vi.fn() },
      idempotency: store,
    });

    expect(order).toEqual(["email", "slack", "webhook"]);
  });

  it("throws on transient failure", async () => {
    const store = makeStore();
    const email = makeAdapter(() => {
      throw new Error("transient");
    });
    const slack = makeAdapter(() => ({ success: true }));

    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email,slack" },
        adapters: { email, slack },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: store,
      })
    ).rejects.toThrow(/transient/i);

    expect(slack.send).not.toHaveBeenCalled();
  });

  it("continues on permanent failure", async () => {
    const store = makeStore();
    const email = makeAdapter(() => ({ success: false, permanentFailure: true }));
    const slack = makeAdapter(() => ({ success: true }));

    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email,slack" },
        adapters: { email, slack },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: store,
      })
    ).resolves.toBeUndefined();

    expect(slack.send).toHaveBeenCalledTimes(1);
  });

  it("skips duplicate deliveries per target", async () => {
    const store = makeStore();
    const email = makeAdapter(() => ({ success: true }));
    const slack = makeAdapter(() => ({ success: true }));

    await deliverContactSubmitted(contact, {
      env: { DELIVERY_TARGETS: "email,slack" },
      adapters: { email, slack },
      logger: { log: vi.fn(), warn: vi.fn() },
      idempotency: store,
    });

    await deliverContactSubmitted(contact, {
      env: { DELIVERY_TARGETS: "email,slack" },
      adapters: { email, slack },
      logger: { log: vi.fn(), warn: vi.fn() },
      idempotency: store,
    });

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(slack.send).toHaveBeenCalledTimes(1);
  });

  it("retries only the failed target on transient error", async () => {
    const store = makeStore();
    const email = makeAdapter(() => ({ success: true }));
    let slackAttempts = 0;
    const slack = makeAdapter(() => {
      slackAttempts += 1;
      if (slackAttempts === 1) throw new Error("transient");
      return { success: true };
    });

    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email,slack" },
        adapters: { email, slack },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: store,
      })
    ).rejects.toThrow(/transient/i);

    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email,slack" },
        adapters: { email, slack },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: store,
      })
    ).resolves.toBeUndefined();

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(slack.send).toHaveBeenCalledTimes(2);
  });

  it("skips work when IN_PROGRESS lease is active (no adapter call)", async () => {
    const clock = { now: 10_000 };
    const idk = createInMemoryDeliveryIdempotencyStoreForTests({
      leaseSeconds: 300,
      nowMs: () => clock.now,
    });
    idk.seedInProgress("worker#msg-1#email", {
      messageId: "msg-1",
      correlationId: "corr-1",
      target: "email",
      startedAt: 9_900,
    });

    const email = makeAdapter(() => ({ success: true }));
    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email", MESSAGE_TTL_SECONDS: "604800" },
        adapters: { email },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: idk.store,
      })
    ).rejects.toThrow(/in progress/i);
    expect(email.send).not.toHaveBeenCalled();
  });

  it("reacquires stale IN_PROGRESS lock and calls adapter", async () => {
    const clock = { now: 400_000 };
    const idk = createInMemoryDeliveryIdempotencyStoreForTests({
      leaseSeconds: 300,
      nowMs: () => clock.now,
    });
    idk.seedInProgress("worker#msg-1#email", {
      messageId: "msg-1",
      correlationId: "corr-1",
      target: "email",
      startedAt: 0,
    });

    const email = makeAdapter(() => ({ success: true }));
    const warn = vi.fn();

    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email", MESSAGE_TTL_SECONDS: "604800" },
        adapters: { email },
        logger: { log: vi.fn(), warn },
        idempotency: idk.store,
      })
    ).resolves.toBeUndefined();

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("stale_lock_reacquired");
  });

  it("skips SUCCEEDED targets without calling adapter", async () => {
    const clock = { now: 1_000 };
    const idk = createInMemoryDeliveryIdempotencyStoreForTests({
      leaseSeconds: 300,
      nowMs: () => clock.now,
    });
    idk.seedSucceeded("worker#msg-1#email", {
      messageId: "msg-1",
      correlationId: "corr-1",
      target: "email",
    });

    const email = makeAdapter(() => ({ success: true }));
    await expect(
      deliverContactSubmitted(contact, {
        env: { DELIVERY_TARGETS: "email", MESSAGE_TTL_SECONDS: "604800" },
        adapters: { email },
        logger: { log: vi.fn(), warn: vi.fn() },
        idempotency: idk.store,
      })
    ).resolves.toBeUndefined();
    expect(email.send).not.toHaveBeenCalled();
  });
});
