import { execFile as nodeExecFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);
const DEFAULT_TAILSCALE_TIMEOUT_MS = 1_500;
const OCTET_PATTERN = /^(?:0|[1-9]\d{0,2})$/;

export type TailscaleExecFile = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
) => Promise<{ stdout: string }>;

export type DetectTailscaleMagicDnsOptions = {
  execFile?: TailscaleExecFile;
  timeoutMs?: number;
};

export type ResolveHostBindAddressesOptions = {
  explicitHost?: string;
  interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
};

export type BuildAdvertisedEndpointsOptions = {
  port: number;
  tailscaleIps: readonly string[];
  magicDnsName?: string | null;
};

export function isTailscaleIpv4(address: string): boolean {
  const parts = address.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!OCTET_PATTERN.test(part)) return false;
    const value = Number(part);
    if (value < 0 || value > 255) return false;
    octets.push(value);
  }
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

export function detectTailscaleIps(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const found = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== 'IPv4') continue;
      if (isTailscaleIpv4(entry.address)) {
        found.add(entry.address);
      }
    }
  }
  return Array.from(found).sort();
}

export async function detectTailscaleMagicDnsName(
  options: DetectTailscaleMagicDnsOptions = {},
): Promise<string | null> {
  const runExecFile: TailscaleExecFile =
    options.execFile ??
    ((file, args, execOptions) =>
      execFileAsync(file, [...args], { timeout: execOptions.timeout, encoding: 'utf8' }));
  const timeoutMs = options.timeoutMs ?? DEFAULT_TAILSCALE_TIMEOUT_MS;
  try {
    const { stdout } = await runExecFile('tailscale', ['status', '--json'], {
      timeout: timeoutMs,
    });
    const parsed = JSON.parse(stdout) as {
      BackendState?: unknown;
      Self?: { DNSName?: unknown };
    };
    if (parsed?.BackendState !== 'Running') return null;
    const rawDnsName = parsed?.Self?.DNSName;
    if (typeof rawDnsName !== 'string') return null;
    const normalized = rawDnsName.trim().replace(/\.+$/, '');
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

export function resolveHostBindAddresses(
  options: ResolveHostBindAddressesOptions = {},
): string[] {
  const explicit = options.explicitHost?.trim();
  if (explicit) return [explicit];
  return ['127.0.0.1', ...detectTailscaleIps(options.interfaces)];
}

export function buildAdvertisedEndpoints(
  options: BuildAdvertisedEndpointsOptions,
): string[] {
  const endpoints: string[] = [];
  for (const ip of options.tailscaleIps) {
    endpoints.push(`http://${ip}:${options.port}`);
  }
  const magicDns = options.magicDnsName?.trim().replace(/\.+$/, '');
  if (magicDns) {
    endpoints.push(`https://${magicDns}`);
  }
  return endpoints;
}
