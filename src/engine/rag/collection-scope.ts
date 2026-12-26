import { createHash } from 'node:crypto';

// This tuple is the portable Doc Index on-disk identity. Never substitute a viewer's connector.
export function originalCollectionId(connector: string, actorId: string, conversationId: string, projectId: unknown) {
  return createHash('sha256')
    .update(JSON.stringify([connector, actorId, conversationId, projectId]))
    .digest('hex').slice(0, 24);
}
