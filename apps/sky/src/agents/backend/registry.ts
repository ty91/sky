import { createAgyAcpSessionFactory } from './agy-acp.js';
import { createClaudeAgentSdkSessionFactory } from './claude.js';
import { createPiSessionFactory } from './pi.js';
import {
  AGENT_BACKENDS,
  type AgentBackend,
  type AgentSessionFactory,
  type BackendRuntimeContext,
} from './types.js';

export type ResolveAgentSessionFactoryOptions = BackendRuntimeContext;

export type ModelValidationResult = { ok: true } | { ok: false; message: string };

export type BackendDescriptor = {
  readonly id: AgentBackend;
  readonly displayName: string;
  readonly requiredSecrets: readonly string[];
  validateModel(model: string): ModelValidationResult;
  createSessionFactory(options: ResolveAgentSessionFactoryOptions): AgentSessionFactory;
};

const PROVIDER_MODEL_PATTERN = /^[^/\s]+\/[^/\s]+$/;

function validateProviderModel(model: string): ModelValidationResult {
  if (!PROVIDER_MODEL_PATTERN.test(model)) {
    return { ok: false, message: 'model must use the provider/model form.' };
  }
  return { ok: true };
}

const BACKEND_DESCRIPTORS: Readonly<Record<AgentBackend, BackendDescriptor>> = {
  pi: {
    id: 'pi',
    displayName: 'Pi',
    requiredSecrets: [],
    validateModel: validateProviderModel,
    createSessionFactory() {
      return createPiSessionFactory;
    },
  },
  'claude-agent-sdk': {
    id: 'claude-agent-sdk',
    displayName: 'Claude Agent SDK',
    requiredSecrets: ['claudeAgentSdk.oauthToken'],
    validateModel(model) {
      const base = validateProviderModel(model);
      if (!base.ok) {
        return base;
      }
      if (!model.startsWith('anthropic/')) {
        return {
          ok: false,
          message: 'Claude Agent SDK models must use the anthropic/<model> form.',
        };
      }
      return { ok: true };
    },
    createSessionFactory(options) {
      const baseEnv = options.env ?? process.env;
      const token = baseEnv.CLAUDE_CODE_OAUTH_TOKEN ?? options.claudeCodeOauthToken;
      return createClaudeAgentSdkSessionFactory({
        ...(token
          ? { env: { ...baseEnv, CLAUDE_CODE_OAUTH_TOKEN: token } }
          : options.env
            ? { env: options.env }
            : {}),
        ...(options.claudeDiagnostics ? { diagnostics: options.claudeDiagnostics } : {}),
      });
    },
  },
  'agy-acp': {
    id: 'agy-acp',
    displayName: 'Antigravity ACP',
    requiredSecrets: [],
    validateModel(model) {
      const base = validateProviderModel(model);
      if (!base.ok) {
        return base;
      }
      if (!model.startsWith('antigravity/')) {
        return {
          ok: false,
          message: 'Antigravity ACP models must use the antigravity/<model> form.',
        };
      }
      return { ok: true };
    },
    createSessionFactory(options) {
      return createAgyAcpSessionFactory({
        ...(options.skyHome ? { skyHome: options.skyHome } : {}),
        ...(options.env ? { env: options.env } : {}),
      });
    },
  },
};

export function isAgentBackend(value: string): value is AgentBackend {
  return (AGENT_BACKENDS as readonly string[]).includes(value);
}

export function getBackendDescriptor(backend: AgentBackend): BackendDescriptor {
  return BACKEND_DESCRIPTORS[backend];
}

export function listBackendDescriptors(): readonly BackendDescriptor[] {
  return AGENT_BACKENDS.map((backend) => BACKEND_DESCRIPTORS[backend]);
}
