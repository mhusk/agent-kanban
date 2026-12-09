export const APP_NAME = 'agent-kanban' as const;

export const SHARED_VERSION = '0.3.2' as const;

export function formatServiceBanner(service: string): string {
  return `${APP_NAME}:${service}@${SHARED_VERSION}`;
}

export * from './schemas/common.js';
export * from './schemas/user.js';
export * from './schemas/card.js';
export * from './schemas/activity.js';
export * from './schemas/comment.js';
export * from './schemas/attachment.js';
export * from './schemas/agent.js';
export * from './schemas/push.js';
export * from './schemas/analytics.js';
export * from './schemas/note.js';
export * from './utils/search.js';
export * from './utils/mentions.js';
export * from './utils/dates.js';
export * from './utils/recurrence.js';
export * from './utils/cardOrder.js';
export * from './utils/checklistDue.js';
export * from './utils/checklistItem.js';
export * from './utils/analytics.js';
export * from './requestLog.js';
