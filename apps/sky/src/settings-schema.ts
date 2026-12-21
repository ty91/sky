import { z } from 'zod';
import { AGENT_BACKENDS } from './agents/backend/types.js';
import { AGENT_EFFORT_LEVELS } from './agents/effort.js';
import { createSkyHome } from './sky-home.js';

const claudeAgentSdkSettingsSchema = z.object({
  oauthToken: z.string().min(1),
});

function createSettingsSchema(defaultWorkspace: string) {
  return z
    .object({
      model: z.string().min(1),
      agentBackend: z.enum(AGENT_BACKENDS).default('pi'),
      claudeAgentSdk: claudeAgentSdkSettingsSchema.optional(),
      effort: z.enum(AGENT_EFFORT_LEVELS).optional(),
      workspace: z.string().default(defaultWorkspace),
    })
    .strict();
}

export type Settings = z.infer<ReturnType<typeof createSettingsSchema>>;

function stripLegacySlackKey(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return raw;
  }
  if (!Object.hasOwn(raw, 'slack')) {
    return raw;
  }
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy.slack;
  return copy;
}

export function parseSettings(
  raw: unknown,
  options: { defaultWorkspace?: string } = {},
): Settings {
  const defaultWorkspace = options.defaultWorkspace ?? createSkyHome().workspaceDir;
  return createSettingsSchema(defaultWorkspace).parse(stripLegacySlackKey(raw));
}
