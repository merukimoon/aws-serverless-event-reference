export type DeliveryTarget = "email" | "slack" | "webhook";

export type DeliveryJob = Readonly<{
  messageId: string;
  correlationId: string;
  receivedAt: string;
}>;

export type DeliveryResult = Readonly<{
  success: boolean;
  permanentFailure?: boolean;
}>;

export interface DeliveryAdapter {
  send(job: DeliveryJob): Promise<DeliveryResult>;
}

