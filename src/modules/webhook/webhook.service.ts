import { prisma } from "../../common/prisma";
import { calculateHmacSha256 } from "../../common/utils/crypto";

export interface PushPayload {
  shop_id?: number;
  partner_id?: number;
  code: number;
  timestamp: number;
  data: Record<string, any>;
}

export interface DispatchOptions {
  partnerId: bigint | number;
  pushCode: number;
  shopId?: bigint | number;
  ordersn?: string;
  payload: PushPayload;
}

// Standard Shopee Push Retry Intervals: 300s (5m), 1800s (30m), 10800s (3h)
const RETRY_DELAYS_SEC = [300, 1800, 10800];

function calculateNextRetry(attemptCount: number): Date | null {
  if (attemptCount >= RETRY_DELAYS_SEC.length) {
    return null; // Max retries exceeded
  }
  return new Date(Date.now() + RETRY_DELAYS_SEC[attemptCount - 1] * 1000);
}

export class WebhookService {
  /**
   * Dispatches a webhook notification to the partner's registered callback URL.
   * Logs attempt, response, and HMAC authorization signature in the WebhookLog table.
   */
  static async dispatch(options: DispatchOptions): Promise<any> {
    const partnerId = BigInt(options.partnerId);
    const partner = await prisma.partner.findUnique({
      where: { partnerId }
    });

    if (!partner || !partner.webhookUrl) {
      console.log(`[WebhookService] No webhook URL configured for Partner ${partnerId}, skipping dispatch.`);
      return null;
    }

    const targetUrl = partner.webhookUrl;
    const rawBody = JSON.stringify(options.payload);
    const signatureBase = `${targetUrl}|${rawBody}`;
    const authHeader = calculateHmacSha256(partner.partnerKey, signatureBase);

    // Initial log creation in database
    const log = await prisma.webhookLog.create({
      data: {
        partnerId,
        pushCode: options.pushCode,
        shopId: options.shopId ? BigInt(options.shopId) : null,
        ordersn: options.ordersn || null,
        targetUrl,
        payloadJson: options.payload as any,
        authHeader,
        attemptCount: 1,
        status: "PENDING"
      }
    });

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000); // 5-second timeout

      const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": authHeader,
          "User-Agent": "Shopee-Push-Dispatcher/2.0"
        },
        body: rawBody,
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const resText = await res.text();
      const isSuccess = res.status >= 200 && res.status < 300;

      const updated = await prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          responseStatus: res.status,
          responseBody: resText.slice(0, 2000),
          status: isSuccess ? "SUCCESS" : "FAILED",
          nextRetryAt: isSuccess ? null : calculateNextRetry(1)
        }
      });

      return updated;
    } catch (err: any) {
      console.warn(`[WebhookService] Delivery failed to ${targetUrl}:`, err.message);

      const updated = await prisma.webhookLog.update({
        where: { id: log.id },
        data: {
          responseStatus: 500,
          responseBody: err.message,
          status: "FAILED",
          nextRetryAt: calculateNextRetry(1)
        }
      });

      return updated;
    }
  }

  /**
   * Retries a bounded batch of failed webhook deliveries that have not exceeded max attempts.
   * Uses bounded concurrency to prevent HTTP request timeouts when many historical failures exist.
   */
  static async retryPendingWebhooks(options: { limit?: number; useCurrentUrl?: boolean } = {}): Promise<{
    retriedCount: number;
    successCount: number;
    remainingFailedCount: number;
  }> {
    const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 20)));
    const useCurrentUrl = Boolean(options.useCurrentUrl);

    const pendingLogs = await prisma.webhookLog.findMany({
      where: {
        status: "FAILED",
        attemptCount: { lt: 3 }
      },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { partner: true }
    });

    let successCount = 0;
    const CONCURRENCY = 5;

    for (let i = 0; i < pendingLogs.length; i += CONCURRENCY) {
      const batch = pendingLogs.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (log) => {
          const targetUrl = (useCurrentUrl && log.partner.webhookUrl) ? log.partner.webhookUrl : log.targetUrl;
          const rawBody = JSON.stringify(log.payloadJson);
          const signatureBase = `${targetUrl}|${rawBody}`;
          const authHeader = calculateHmacSha256(log.partner.partnerKey, signatureBase);
          const nextAttempt = log.attemptCount + 1;

          try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 5000);

            const res = await fetch(targetUrl, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": authHeader,
                "User-Agent": "Shopee-Push-Dispatcher/2.0"
              },
              body: rawBody,
              signal: controller.signal
            });

            clearTimeout(timeoutId);
            const resText = await res.text();
            const isSuccess = res.status >= 200 && res.status < 300;

            await prisma.webhookLog.update({
              where: { id: log.id },
              data: {
                targetUrl,
                authHeader,
                attemptCount: nextAttempt,
                responseStatus: res.status,
                responseBody: resText.slice(0, 2000),
                status: isSuccess ? "SUCCESS" : "FAILED",
                nextRetryAt: isSuccess ? null : calculateNextRetry(nextAttempt)
              }
            });

            if (isSuccess) successCount++;
          } catch (err: any) {
            await prisma.webhookLog.update({
              where: { id: log.id },
              data: {
                targetUrl,
                authHeader,
                attemptCount: nextAttempt,
                responseStatus: 500,
                responseBody: err.message,
                status: "FAILED",
                nextRetryAt: calculateNextRetry(nextAttempt)
              }
            });
          }
        })
      );
    }

    const remainingFailedCount = await prisma.webhookLog.count({
      where: {
        status: "FAILED",
        attemptCount: { lt: 3 }
      }
    });

    return {
      retriedCount: pendingLogs.length,
      successCount,
      remainingFailedCount
    };
  }

  /**
   * Helper to dispatch Return Update Push (Code 29) to partner webhook.
   */
  static async dispatchReturnUpdate(params: {
    partnerId: bigint | number;
    shopId: bigint | number;
    orderSn: string;
    returnSn: string;
    updateField: string;
    oldValue: string;
    newValue: string;
  }): Promise<any> {
    const timestamp = Math.floor(Date.now() / 1000);
    const payload: PushPayload = {
      code: 29,
      shop_id: Number(params.shopId),
      timestamp,
      data: {
        order_sn: params.orderSn,
        return_sn: params.returnSn,
        updated_values: [
          {
            update_field: params.updateField,
            old_value: params.oldValue,
            new_value: params.newValue,
            update_time: timestamp
          }
        ]
      }
    };

    return this.dispatch({
      partnerId: params.partnerId,
      pushCode: 29,
      shopId: params.shopId,
      ordersn: params.orderSn,
      payload
    });
  }
}
