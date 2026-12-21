import { type Db, listActiveDevices } from "@notification-service/db";
import { ApnsTopic } from "../apns/client";

export type TopicEnv = { APNS_TOPICS: string };

export function configuredTopic(env: TopicEnv): string | undefined {
  return ApnsTopic.safeParse(env.APNS_TOPICS).data;
}

export async function listDeliveryDevices(db: Db, accountId: string, env: TopicEnv) {
  const topic = configuredTopic(env);
  if (topic === undefined) return [];
  return (await listActiveDevices(db, accountId)).filter((device) => device.topic === topic);
}
