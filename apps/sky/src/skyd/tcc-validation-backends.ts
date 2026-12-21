import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createAgyAcpSessionFactory } from '../agents/backend/agy-acp.js';
import { createPiSessionFactoryWithDeps } from '../agents/backend/pi.js';
import { createClaudeAgentSdkSessionFactory } from '../agents/backend/claude.js';
import type {
  AgentSessionFactory,
  CreateAgentSessionOptions,
} from '../agents/backend/types.js';
import type { Settings } from '../settings.js';
import type { SkyHome } from '../sky-home.js';

export function createObservedValidationBackend(
  settings: Settings,
  record: (event: unknown) => void,
  skyHome?: SkyHome,
): AgentSessionFactory {
  switch (settings.agentBackend) {
    case 'pi':
      return createPiSessionFactoryWithDeps({
        DefaultResourceLoader,
        getAgentDir,
        ModelRuntime,
        SessionManager,
        createAgentSession: async (options) => {
          const created = await createAgentSession(options);
          created.session.subscribe((event) => {
            if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
              record(event);
            }
          });
          return created;
        },
      });
    case 'claude-agent-sdk': {
      const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? settings.claudeAgentSdk?.oauthToken;
      return createClaudeAgentSdkSessionFactory({
        ...(token ? { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token } } : {}),
        query: (options) => {
          const result = query(options);
          const iterate = result[Symbol.asyncIterator].bind(result);
          result[Symbol.asyncIterator] = async function* () {
            for await (const message of { [Symbol.asyncIterator]: iterate }) {
              if (message.type === 'assistant' || message.type === 'user') {
                const content = message.message.content;
                if (Array.isArray(content)) {
                  const blocks = content.filter((block) =>
                    block.type === 'tool_use' || block.type === 'tool_result');
                  if (blocks.length > 0) record({ type: message.type, content: blocks });
                }
              }
              yield message;
            }
          };
          return result;
        },
      });
    }
    case 'agy-acp': {
      const inner = createAgyAcpSessionFactory(skyHome ? { skyHome } : {});
      return Object.assign(
        async (options: CreateAgentSessionOptions) => {
          const session = await inner(options);
          session.subscribe((event) => {
            if (event.type === 'tool_start' || event.type === 'tool_end') {
              record(event);
            }
          });
          return session;
        },
        {
          backend: 'agy-acp' as const,
          close: inner.close,
        },
      );
    }
    default: {
      const exhaustive: never = settings.agentBackend;
      throw new Error(`Unsupported agent backend: ${String(exhaustive)}`);
    }
  }
}
