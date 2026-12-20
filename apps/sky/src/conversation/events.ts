import type {
  BackgroundTaskSummary,
  ChatMessageRecord,
  ConversationListItem,
} from './types.js';

export type ToolActivityStatus = 'running' | 'completed' | 'error';

export type QueuedMessageRecord = {
  id: string;
  conversationId: string;
  commandId?: string;
  text: string;
  attachmentIds: string[];
  createdAt: number;
};

export type HostEvent =
  | { type: 'conversation_upserted'; conversation: ConversationListItem }
  | { type: 'conversation_deleted'; conversationId: string }
  | { type: 'message_created'; conversationId: string; message: ChatMessageRecord }
  | { type: 'message_updated'; conversationId: string; message: ChatMessageRecord }
  | { type: 'queue_updated'; conversationId: string; queuedMessages: QueuedMessageRecord[] }
  | { type: 'turn_started'; conversationId: string; turnId: string; assistantMessageId: string }
  | { type: 'text_delta'; conversationId: string; turnId: string; messageId: string; delta: string }
  | {
      type: 'tool_activity';
      conversationId: string;
      turnId: string;
      toolCallId: string;
      toolName: string;
      status: ToolActivityStatus;
      summary?: string;
    }
  | { type: 'turn_completed'; conversationId: string; turnId: string; message: ChatMessageRecord }
  | { type: 'turn_interrupted'; conversationId: string; turnId: string; messageId: string }
  | { type: 'turn_failed'; conversationId: string; turnId: string; messageId: string; error: string }
  | { type: 'scheduler_updated' }
  | { type: 'task_updated'; task: BackgroundTaskSummary };

export type HostEventListener = (event: HostEvent) => void;

export type HostEventBus = {
  publish(event: HostEvent): void;
  subscribe(listener: HostEventListener): () => void;
  subscriberCount(): number;
};

export function createHostEventBus(): HostEventBus {
  const listeners = new Set<HostEventListener>();

  return {
    publish(event) {
      for (const listener of Array.from(listeners)) {
        try {
          listener(event);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[host-events] listener error for ${event.type}: ${message}`);
        }
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    subscriberCount() {
      return listeners.size;
    },
  };
}
