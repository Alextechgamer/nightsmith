/**
 * Fire-and-forget webhook notifier. Failures are reported in the result,
 * never thrown — a broken webhook must not take down the loop.
 */
export interface NotifyEvent {
  type: string;
  timestamp: string;
  payload?: Record<string, unknown>;
}

export interface NotifyResult {
  ok: boolean;
  status?: number;
}

export interface WebhookNotifierOptions {
  url: string;
  timeoutMs?: number;
}

export class WebhookNotifier {
  private readonly url: string;
  private readonly timeoutMs: number;

  constructor(options: WebhookNotifierOptions) {
    this.url = options.url;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async notify(event: NotifyEvent): Promise<NotifyResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(event),
        signal: controller.signal
      });
      return { ok: response.ok, status: response.status };
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }
}
