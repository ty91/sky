import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import { importSlackDmThreads } from '../conversation/slack-dm-import.js';
import { createSkyHome, type SkyHome } from '../sky-home.js';

function readLegacySlackToken(skyHome: SkyHome): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(skyHome.secretsFile, 'utf8');
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (parsed && typeof parsed === 'object') {
    if ('secrets' in parsed) {
      const secrets = (parsed as { secrets?: unknown }).secrets;
      if (secrets && typeof secrets === 'object' && 'slack.botToken' in secrets) {
        const stored = (secrets as Record<string, unknown>)['slack.botToken'];
        if (stored && typeof stored === 'object' && 'value' in stored) {
          const value = (stored as { value?: unknown }).value;
          if (typeof value === 'string' && value.trim().length > 0) {
            return value.trim();
          }
        }
      }
    }
    if ('slack' in parsed) {
      const slack = (parsed as { slack?: unknown }).slack;
      if (slack && typeof slack === 'object' && 'botToken' in slack) {
        const botToken = (slack as { botToken?: unknown }).botToken;
        if (typeof botToken === 'string' && botToken.trim().length > 0) {
          return botToken.trim();
        }
      }
    }
  }

  return undefined;
}

export function resolveSlackImportToken(
  explicitToken: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  skyHome: SkyHome,
): string | undefined {
  const fromFlag = explicitToken?.trim();
  if (fromFlag) return fromFlag;
  const fromEnv = env.SLACK_BOT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  return readLegacySlackToken(skyHome);
}

export const importSlackDmCommand = new Command('import-slack-dm')
  .description('Import Slack DM threads into the local Sky conversation store')
  .option('--token <token>', 'Slack bot token (defaults to SLACK_BOT_TOKEN or secrets.json)')
  .option('--include-channels', 'Also import public and private channels')
  .action(async (opts: { token?: string; includeChannels?: boolean }) => {
    const skyHome = createSkyHome();
    const token = resolveSlackImportToken(opts.token, process.env, skyHome);
    if (!token) {
      throw new Error(
        'Slack bot token not found. Provide --token, set SLACK_BOT_TOKEN, or ensure slack.botToken exists in secrets.json.',
      );
    }

    const result = await importSlackDmThreads({
      skyHome,
      token,
      includeChannels: opts.includeChannels === true,
    });

    console.log(
      `Imported Slack DMs: ${result.importedConversations} new conversation(s), ${result.updatedConversations} updated conversation(s), ${result.importedMessages} message(s) across ${result.channelsScanned} channel(s).`,
    );
  });
