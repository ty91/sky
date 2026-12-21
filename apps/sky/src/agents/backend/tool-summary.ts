const TOOL_SUMMARY_MAX_LENGTH = 80;
const TOOL_SUMMARY_KEYS = [
  'command',
  'CommandLine',
  'command_line',
  'commandLine',
  'file_path',
  'AbsolutePath',
  'absolute_path',
  'TargetFile',
  'target_file',
  'pattern',
  'query',
  'path',
  'Path',
  'url',
  'title',
  'prompt',
] as const;

export function summarizeToolInput(input: unknown): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const record = input as Record<string, unknown>;
  for (const key of TOOL_SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string') {
      const collapsed = value.replace(/\s+/g, ' ').trim();
      if (collapsed.length > 0) {
        return collapsed.length > TOOL_SUMMARY_MAX_LENGTH
          ? collapsed.slice(0, TOOL_SUMMARY_MAX_LENGTH)
          : collapsed;
      }
    }
  }
  return undefined;
}
