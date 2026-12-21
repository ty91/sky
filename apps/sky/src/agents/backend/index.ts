import { createPiSessionFactory } from './pi.js';
import {
  getBackendDescriptor,
  isAgentBackend,
  listBackendDescriptors,
  type BackendDescriptor,
  type ModelValidationResult,
  type ResolveAgentSessionFactoryOptions,
} from './registry.js';
import type { AgentBackend, AgentSessionFactory } from './types.js';

export const createDefaultAgentSessionFactory: AgentSessionFactory = createPiSessionFactory;

export type { BackendDescriptor, ModelValidationResult, ResolveAgentSessionFactoryOptions };

export function resolveAgentSessionFactory(
  agentBackend: AgentBackend,
  options: ResolveAgentSessionFactoryOptions = {},
): AgentSessionFactory {
  return getBackendDescriptor(agentBackend).createSessionFactory(options);
}

export { getBackendDescriptor, isAgentBackend, listBackendDescriptors };
