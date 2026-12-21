import { recordTelemetry } from "./telemetry";

export async function recordQueueMetrics(queue: Pick<Queue, "metrics">, now: number) {
  try {
    const metrics = await queue.metrics();
    if (!Number.isSafeInteger(metrics.backlogCount) || metrics.backlogCount < 0) throw new Error();
    if (!Number.isSafeInteger(metrics.backlogBytes) || metrics.backlogBytes < 0) throw new Error();
    // The estimated count can reach zero while bytes remain. Check both before treating the queue
    // as empty (#39).
    const hasBacklog = metrics.backlogCount > 0 || metrics.backlogBytes > 0;
    const oldest = metrics.oldestMessageTimestamp?.getTime();
    if (hasBacklog && (oldest === undefined || !Number.isFinite(oldest) || oldest <= 0))
      throw new Error();
    recordTelemetry({
      event: "queue_state",
      backlog_count: metrics.backlogCount,
      backlog_bytes: metrics.backlogBytes,
      oldest_age_seconds:
        !hasBacklog || oldest === undefined ? 0 : Math.max(0, Math.floor((now - oldest) / 1000)),
    });
  } catch {
    // Report retrieval failures separately from empty queues and omit exception details.
    console.error(JSON.stringify({ event: "queue_metrics_unavailable" }));
  }
}
