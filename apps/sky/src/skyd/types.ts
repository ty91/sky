import type { AgentBackend } from '../agents/backend/types.js';
import type { RuntimeKind } from '../runtime-identity.js';

export type RuntimeState =
  | 'starting'
  | 'ready'
  | 'needs_configuration'
  | 'degraded'
  | 'draining';

export type HostGatewayStatus = {
  state: 'starting' | 'listening' | 'failed' | 'stopped';
  hostId: string;
  hosts: string[];
  port: number;
  tailscaleIps: string[];
  magicDnsName: string | null;
  error: { code: string } | null;
};

export type DaemonStatus = {
  instanceId: string;
  supervision: {
    mode: 'launchd' | 'foreground';
  };
  process: {
    pid: number;
    state: 'running' | 'stopping';
    startedAt: string;
    uptimeMs: number;
  };
  runtime: {
    kind: RuntimeKind;
    state: RuntimeState;
  };
  productVersion: string;
  agent: {
    backend: AgentBackend | null;
    model: string | null;
  };
  host?: HostGatewayStatus;
  activeWorkCount: number;
  recentErrors: Array<{
    code: string;
    at: string;
  }>;
};
