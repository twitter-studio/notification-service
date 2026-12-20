import { type Db, listActiveDevices } from "@notification-service/db";

export type TopicEnv = { APNS_TOPICS: string };

/** 送ってよい topic (Bundle ID) の一覧。設定 `APNS_TOPICS` (カンマ区切り)。 */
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
