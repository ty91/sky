import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDirectory,
  ensurePrivateFile,
  type SkyHome,
} from '../../sky-home.js';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 8_000;

export type ToolOutputGateInput = {
  text: string;
  skyHome?: SkyHome;
  label: string;
  maxChars?: number;
};

export type ToolOutputGateResult = {
  text: string;
  spilled: boolean;
  spillPath?: string;
  originalChars: number;
};

export function gateToolOutput(input: ToolOutputGateInput): ToolOutputGateResult {
  const maxChars = input.maxChars ?? DEFAULT_TOOL_OUTPUT_MAX_CHARS;
  const originalChars = input.text.length;

  if (originalChars <= maxChars) {
    return {
      text: input.text,
      spilled: false,
      originalChars,
    };
  }

  let spillPath: string | undefined;
  if (input.skyHome) {
    const spillDir = path.join(input.skyHome.rootDir, 'spill');
    ensurePrivateDirectory(spillDir);
    spillPath = path.join(spillDir, `${randomUUID()}.txt`);
    writeFileSync(spillPath, input.text, { encoding: 'utf8', mode: 0o600 });
    ensurePrivateFile(spillPath);
  }

  const previewLimit =
    maxChars > 1_000 ? Math.max(1_000, maxChars - 1_200) : Math.max(1, Math.floor(maxChars * 0.8));
  const preview = input.text.slice(0, previewLimit);
  const truncatedChars = originalChars - preview.length;

  const footer = spillPath
    ? `\n\n[Output truncated (${input.label}): ${truncatedChars} of ${originalChars} chars omitted. Full output saved to ${spillPath} — use Read to inspect.]`
    : `\n\n[Output truncated (${input.label}): ${truncatedChars} of ${originalChars} chars omitted.]`;

  return {
    text: `${preview}${footer}`,
    spilled: true,
    ...(spillPath !== undefined ? { spillPath } : {}),
    originalChars,
  };
}
