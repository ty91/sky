import { formatKstDateKey, MAX_HANDOFF_CHARS, truncateText } from './context-envelope.js';
import type {
  ChatMessageRecord,
  ConversationManager,
  ConversationSegmentRecord,
  ConversationStore,
} from './types.js';

export type SegmentRolloverReason =
  | 'manual'
  | 'token_hard_cap'
  | 'idle_token_threshold'
  | 'idle_turn_threshold'
  | 'idle_day_boundary';

export type StewardThresholds = {
  idleMs: number;
  idleTokenThreshold: number;
  idleTurnThreshold: number;
  hardCapTokens: number;
  hardCapQuietMs: number;
  emergencyCapTokens: number;
};

export const DEFAULT_STEWARD_THRESHOLDS: StewardThresholds = {
  idleMs: 30 * 60 * 1000,
  idleTokenThreshold: 20_000,
  idleTurnThreshold: 12,
  hardCapTokens: 80_000,
  hardCapQuietMs: 2 * 60 * 1000,
  emergencyCapTokens: 160_000,
};

export type SegmentRolloverContext = {
  conversationId: string;
  segment: ConversationSegmentRecord;
  reason: SegmentRolloverReason | string;
  messages: ChatMessageRecord[];
};

export type SegmentRolloverResult = {
  rolledOver: boolean;
  reason?: SegmentRolloverReason | string;
  segmentId?: string;
  closedSegment?: ConversationSegmentRecord;
  handoffSummary?: string;
};

export type SegmentStewardDeps = {
  store: ConversationStore;
  conversationManager: ConversationManager;
  hasActiveTurn: (conversationId: string) => boolean;
  publishConversationUpserted: (conversationId: string) => void;
  backendName?: string;
  now?: () => number;
  thresholds?: Partial<StewardThresholds>;
  summarizeSegment?: (context: SegmentRolloverContext) => Promise<string | undefined>;
};

export type SegmentSteward = {
  checkAndRolloverMain(nowMs?: number): Promise<SegmentRolloverResult>;
  rolloverMain(reason?: SegmentRolloverReason | string): Promise<SegmentRolloverResult>;
};

export function evaluateSegmentRollover(
  segment: ConversationSegmentRecord,
  nowMs: number,
  thresholds: Partial<StewardThresholds> = {},
): SegmentRolloverReason | null {
  if (segment.status !== 'active') {
    return null;
  }

  const resolved: StewardThresholds = {
    ...DEFAULT_STEWARD_THRESHOLDS,
    ...thresholds,
  };
  const effectiveEmergencyCapTokens = Math.max(
    resolved.hardCapTokens,
    resolved.emergencyCapTokens,
  );

  if (segment.lastInputTokens >= effectiveEmergencyCapTokens) {
    return 'token_hard_cap';
  }

  if (segment.lastTurnAt === undefined) {
    if (segment.lastInputTokens >= resolved.hardCapTokens && resolved.hardCapQuietMs <= 0) {
      return 'token_hard_cap';
    }
    return null;
  }

  const quietMs = nowMs - segment.lastTurnAt;

  if (segment.lastInputTokens >= resolved.hardCapTokens && quietMs >= resolved.hardCapQuietMs) {
    return 'token_hard_cap';
  }

  if (quietMs < resolved.idleMs) {
    return null;
  }

  if (segment.lastInputTokens >= resolved.idleTokenThreshold) {
    return 'idle_token_threshold';
  }

  if (segment.turnCount >= resolved.idleTurnThreshold) {
    return 'idle_turn_threshold';
  }

  if (formatKstDateKey(segment.lastTurnAt) !== formatKstDateKey(nowMs)) {
    return 'idle_day_boundary';
  }

  return null;
}

export function buildFallbackHandoffSummary(
  messages: ChatMessageRecord[],
  maxChars: number = MAX_HANDOFF_CHARS,
): string {
  const meaningful = messages.filter(
    (message) => message.status !== 'streaming' && message.content.trim().length > 0,
  );
  if (meaningful.length === 0 || maxChars <= 0) {
    return '';
  }

  const formattedLines = meaningful.map((message) => {
    const speaker =
      message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Assistant' : 'System';
    const collapsed = message.content.replace(/\s+/g, ' ').trim();
    const snippet = truncateText(collapsed, 280);
    return `- ${speaker}: ${snippet}`;
  });

  const selected: string[] = [];
  let totalLength = 0;
  for (let i = formattedLines.length - 1; i >= 0; i -= 1) {
    const line = formattedLines[i]!;
    const added = selected.length === 0 ? line.length : line.length + 1;
    if (totalLength + added > maxChars) {
      if (selected.length === 0) {
        selected.push(truncateText(line, maxChars));
      }
      break;
    }
    selected.push(line);
    totalLength += added;
  }

  selected.reverse();
  return selected.join('\n');
}

function collectSegmentMessages(
  store: ConversationStore,
  conversationId: string,
  startSeq: number,
  endSeq: number,
): ChatMessageRecord[] {
  const page = store.listMessages(
    conversationId,
    startSeq > 0 ? { afterSeq: startSeq - 1 } : undefined,
  );
  return page.messages.filter((message) => message.seq <= endSeq);
}

export function createSegmentSteward(deps: SegmentStewardDeps): SegmentSteward {
  const now = deps.now ?? Date.now;
  const thresholds: StewardThresholds = {
    ...DEFAULT_STEWARD_THRESHOLDS,
    ...deps.thresholds,
  };
  let automaticRolloverInFlight = false;

  function findActiveMainSegment(mainId: string): ConversationSegmentRecord | undefined {
    return (
      (deps.backendName !== undefined
        ? deps.store.getActiveSegment(mainId, deps.backendName)
        : undefined) ?? deps.store.getActiveSegment(mainId)
    );
  }

  function latestMessageSeq(conversationId: string, fallbackSeq: number): number {
    return deps.store.listMessages(conversationId, { limit: 1 }).latestSeq ?? fallbackSeq;
  }

  async function executeRolloverMain(
    reason: SegmentRolloverReason | string,
    options: { abortOnConcurrentActivity: boolean },
  ): Promise<SegmentRolloverResult> {
    const main = deps.store.ensureMainConversation();
    const active = findActiveMainSegment(main.id);

    if (!active) {
      if (options.abortOnConcurrentActivity) {
        return { rolledOver: false, reason };
      }
      await deps.conversationManager.purge(main.id);
      deps.publishConversationUpserted(main.id);
      return { rolledOver: false, reason };
    }

    const snapshotLatestSeq = latestMessageSeq(main.id, active.endSeq ?? active.startSeq);
    const endSeq = Math.max(active.startSeq, snapshotLatestSeq);
    const segmentMessages = collectSegmentMessages(deps.store, main.id, active.startSeq, endSeq);

    let summarized: string | undefined;
    if (deps.summarizeSegment) {
      const candidate = await deps.summarizeSegment({
        conversationId: main.id,
        segment: active,
        reason,
        messages: segmentMessages,
      });
      if (candidate && candidate.trim().length > 0) {
        summarized = truncateText(candidate.trim(), MAX_HANDOFF_CHARS);
      }
    }

    if (options.abortOnConcurrentActivity) {
      if (deps.hasActiveTurn(main.id)) {
        return { rolledOver: false };
      }
      const currentActive = findActiveMainSegment(main.id);
      if (!currentActive || currentActive.id !== active.id) {
        return { rolledOver: false };
      }
      const currentLatestSeq = latestMessageSeq(
        main.id,
        currentActive.endSeq ?? currentActive.startSeq,
      );
      if (
        currentLatestSeq !== snapshotLatestSeq ||
        currentActive.turnCount !== active.turnCount ||
        currentActive.lastTurnAt !== active.lastTurnAt
      ) {
        return { rolledOver: false };
      }
    }

    const fallback = buildFallbackHandoffSummary(segmentMessages, MAX_HANDOFF_CHARS);
    const handoffSummary = summarized || fallback || undefined;

    const closedSegment = deps.store.closeSegment(active.id, {
      status: 'rolled_over',
      endSeq,
      ...(handoffSummary !== undefined ? { handoffSummary } : {}),
      closedAt: now(),
    });

    await deps.conversationManager.purge(main.id);
    deps.publishConversationUpserted(main.id);

    return {
      rolledOver: true,
      reason,
      ...(closedSegment ? { segmentId: closedSegment.id, closedSegment } : {}),
      ...(handoffSummary !== undefined ? { handoffSummary } : {}),
    };
  }

  async function rolloverMain(
    reason: SegmentRolloverReason | string = 'manual',
  ): Promise<SegmentRolloverResult> {
    return executeRolloverMain(reason, { abortOnConcurrentActivity: false });
  }

  async function checkAndRolloverMain(nowMs?: number): Promise<SegmentRolloverResult> {
    if (automaticRolloverInFlight) {
      return { rolledOver: false };
    }

    const currentNow = nowMs ?? now();
    const main = deps.store.ensureMainConversation();
    if (deps.hasActiveTurn(main.id)) {
      return { rolledOver: false };
    }

    const active = findActiveMainSegment(main.id);
    if (!active) {
      return { rolledOver: false };
    }

    const reason = evaluateSegmentRollover(active, currentNow, thresholds);
    if (!reason) {
      return { rolledOver: false };
    }

    automaticRolloverInFlight = true;
    try {
      return await executeRolloverMain(reason, { abortOnConcurrentActivity: true });
    } finally {
      automaticRolloverInFlight = false;
    }
  }

  return {
    checkAndRolloverMain,
    rolloverMain,
  };
}
