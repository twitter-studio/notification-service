import { type Db, listActiveDevices } from "@notification-service/db";

export type TopicEnv = { APNS_TOPICS: string };

/** Allowed topics (bundle IDs) from the comma-separated `APNS_TOPICS` setting. */
export function allowedTopics(env: TopicEnv): ReadonlySet<string> {
  return new Set(
    env.APNS_TOPICS.split(",")
      .map((topic) => topic.trim())
      .filter((topic) => topic.length > 0),
  );
}

export async function listDeliveryDevices(db: Db, accountId: string, env: TopicEnv) {
  const topics = allowedTopics(env);
  return (await listActiveDevices(db, accountId)).filter((device) => topics.has(device.topic));
}
