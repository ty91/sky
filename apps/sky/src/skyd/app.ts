import { randomUUID } from 'node:crypto';
import os from 'node:os';
import {
  startBotRuntime,
  type BotRuntime,
  type BotRuntimeOptions,
} from '../bot.js';
import { createConfiguration, type ConfigurationInspection } from '../configuration.js';
import {
  createRuntimeController,
  type RuntimeController,
  type SupervisionMode,
} from '../runtime/controller.js';
import type { BackoffOptions } from '../runtime/retry.js';
import { prepareConversationStorage } from '../conversation/storage-migration.js';
import { createHostEventBus } from '../conversation/events.js';
import { openConversationStore } from '../conversation/store.js';
import type {
  ConversationRecord,
  ConversationTurnOptions,
  ConversationTurnResult,
  CreateConversationOptions,
} from '../conversation/types.js';
import type { Settings } from '../settings.js';
import {
  createSkyHome,
  prepareSkyHome,
  type SkyHome,
} from '../sky-home.js';
import { ControlError, createDaemonControl, type DaemonControl } from './control.js';
import { startControlServer, type ControlServer } from './control-uds.js';
import { createAdminAuthentication } from './admin-auth.js';
import {
  DEFAULT_ADMIN_HOST,
  DEFAULT_ADMIN_PORT,
  startAdminHttpServer,
  type AdminAssetReader,
  type AdminHttpServer,
} from './admin-http.js';
import { createJsonlLogger, type JsonlLoggerOptions } from './logger.js';
import { createMaintenanceOperationRunner } from './maintenance.js';
import {
  createMaintenanceTicker,
  type MaintenanceTickerOptions,
} from './maintenance-ticker.js';
import { createMaintenanceStateStore } from './maintenance-state.js';
import {
  createOperationRegistry,
  type OperationRecord,
  type OperationRegistry,
  type OperationRegistryOptions,
  type OperationRunner,
} from './operations.js';
import { ConfigurationError } from '../configuration.js';
import type {
  AdminGatewayStatus,
  DaemonStatus,
  RuntimeState,
  SlackConnectionState,
} from './types.js';
import { runDiagnostics } from '../diagnostics.js';
import { openScheduledJobStore } from '../scheduler/store.js';
import type { ScheduledJobStore } from '../scheduler/types.js';
import { inspectWorkspacePrompts } from '../workspace-prompts.js';
import {
  connectionTargetForSecret,
  createConnections,
  type ConnectionsOptions,
} from '../connections.js';
import { inspectLaunchAgent, type LaunchdStatus } from '../service/launch-agent.js';
import { createSkydClaudeDiagnostics } from './claude-diagnostics.js';
import { PRODUCT_VERSION } from '../product-version.js';
import { RUNTIME_KIND } from '../runtime-identity.js';
import { createTccValidation, type TccValidation } from './tcc-validation.js';
import { openHostAuthStore } from './host-auth.js';
import { startHostHttpServer, type HostHttpServer } from './host-http.js';
import { HOST_PROTOCOL_VERSION, type HostIdentity } from './host-types.js';
import { detectTailscaleIps } from './tailscale.js';

export type RuntimeStarter = (
  settings: Settings,
  runtimeController: RuntimeController,
  skyHome: SkyHome,
  scheduledJobStore: ScheduledJobStore,
  runtimeOptions?: BotRuntimeOptions,
) => Promise<BotRuntime>;

export type StartSkydOptions = {
  skyHome?: SkyHome;
  rootDir?: string;
  homeDir?: string;
  productVersion?: string;
  startRuntime?: RuntimeStarter;
  runtimeDependencies?: Pick<BotRuntimeOptions, 'createSession' | 'slackSdk' | 'scheduler'>;
  backoff?: BackoffOptions;
  random?: () => number;
  logger?: JsonlLoggerOptions;
  supervisionMode?: SupervisionMode;
  restartDrainTimeoutMs?: number;
  stopDrainTimeoutMs?: number;
  runOperation?: OperationRunner;
  operationRegistry?: Omit<OperationRegistryOptions, 'runtimeController' | 'logger' | 'run'>;
  maintenanceTicker?: Omit<
    MaintenanceTickerOptions,
    | 'submitOperation'
    | 'waitForOperation'
    | 'loadDreamWatermark'
    | 'recordDreamSuccess'
    | 'isConfigurationReady'
    | 'logger'
  >;
  admin?:
    | false
    | {
        host?: string;
        port?: number;
        now?: () => Date;
        assets?: AdminAssetReader;
      };
  hostApi?:
    | false
    | {
        host?: string;
        port?: number;
        now?: () => number;
        interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
        detectMagicDnsName?: () => Promise<string | null>;
      };
  connections?: Omit<ConnectionsOptions, 'homeDir'>;
  configurationEnv?: NodeJS.ProcessEnv;
  inspectLaunchAgent?: () => LaunchdStatus | Promise<LaunchdStatus>;
};

function operationIsTerminal(operation: OperationRecord): boolean {
  return (
    operation.state === 'succeeded' ||
    operation.state === 'failed' ||
    operation.state === 'cancelled'
  );
}

function waitForOperationTerminal(
  operations: OperationRegistry,
  operationId: string,
  signal: AbortSignal,
): Promise<OperationRecord> {
  if (signal.aborted) return Promise.reject(new Error('Scheduled operation observation aborted.'));
  const observed = operations.events(operationId);
  if (!observed) return Promise.reject(new Error('Scheduled operation was not found.'));
  if (operationIsTerminal(observed.operation)) return Promise.resolve(observed.operation);
  return new Promise((resolve, reject) => {
    const abort = () => {
      unsubscribe();
      reject(new Error('Scheduled operation observation aborted.'));
    };
    const unsubscribe = observed.subscribe((event) => {
      if (event.type !== 'succeeded' && event.type !== 'failed' && event.type !== 'cancelled') {
        return;
      }
      unsubscribe();
      signal.removeEventListener('abort', abort);
      const operation = operations.get(operationId);
      if (operation) resolve(operation);
      else reject(new Error('Scheduled operation was not found after completion.'));
    });
    signal.addEventListener('abort', abort, { once: true });
  });
}

export type Skyd = {
  paths: SkyHome;
  control: DaemonControl;
  status(): DaemonStatus;
  hostApi?: {
    port: number;
    hosts: string[];
    identity(): HostIdentity;
  };
  finished: Promise<void>;
  createConversation(options?: CreateConversationOptions): string;
  getConversation(id: string): ConversationRecord | undefined;
  runTurn(conversationId: string, text: string, options?: ConversationTurnOptions): Promise<ConversationTurnResult>;
  close(): Promise<void>;
};

type MutableStatus = {
  runtimeState: RuntimeState;
  slackState: SlackConnectionState;
  slackAttempts: number;
  nextRetryAt: string | null;
  backend: 'pi' | 'claude-agent-sdk' | null;
  model: string | null;
  admin: AdminGatewayStatus;
  recentErrors: Array<{ code: string; at: string }>;
};

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
}

export async function startSkyd(options: StartSkydOptions = {}): Promise<Skyd> {
  process.umask(0o077);
  const paths =
    options.skyHome ?? createSkyHome({ rootDir: options.rootDir, homeDir: options.homeDir });
  prepareSkyHome(paths);
  prepareConversationStorage(paths);
  const instanceId = randomUUID();
  const logger = createJsonlLogger(paths.logFile, {
    ...options.logger,
    instanceId,
  });
  const startedAt = new Date();
  const runtimeController = createRuntimeController({
    supervisionMode: options.supervisionMode ?? 'foreground',
    restartTimeoutMs: options.restartDrainTimeoutMs,
    stopTimeoutMs: options.stopDrainTimeoutMs,
  });
  const claudeDiagnostics = createSkydClaudeDiagnostics({
    paths,
    logger,
    supervisionMode: runtimeController.supervisionMode,
  });
  const adminOptions = options.admin === false ? undefined : (options.admin ?? {});
  const hostApiOptions =
    options.hostApi !== undefined && options.hostApi !== false ? options.hostApi : undefined;
  const adminHost = adminOptions?.host ?? DEFAULT_ADMIN_HOST;
  const adminPort = adminOptions?.port ?? DEFAULT_ADMIN_PORT;
  const productVersion = options.productVersion ?? PRODUCT_VERSION;
  const initialConversationStore = openConversationStore(paths);
  const hostId = initialConversationStore.getHostId();
  initialConversationStore.close();
  const eventBus = createHostEventBus();
  const hostAuth = openHostAuthStore(paths, {
    now: hostApiOptions?.now,
    protect: (values) => logger.protect(values),
  });
  let hostServer: HostHttpServer | undefined;
  const mutable: MutableStatus = {
    runtimeState: 'starting',
    slackState: 'not_configured',
    slackAttempts: 0,
    nextRetryAt: null,
    backend: null,
    model: null,
    admin: {
      state: adminOptions ? 'starting' : 'stopped',
      host: adminHost,
      port: adminPort,
      error: null,
    },
    recentErrors: [],
  };
  let activeSettings: Settings | undefined;
  let activeConfigurationRevision: number | null = null;
  let activeConfigurationIdentity: string | undefined;
  let runtime: BotRuntime | undefined;
  const configuration = createConfiguration(paths, { env: options.configurationEnv });
  const connections = createConnections(configuration, {
    homeDir: options.homeDir ?? os.homedir(),
    ...options.connections,
    claudeDiagnostics,
  });
  const scheduledJobStore = openScheduledJobStore(paths);
  const controlConfiguration = (inspection: ConfigurationInspection) => ({
    ...inspection.public,
    activeRevision: activeConfigurationRevision,
    restartRequired:
      activeConfigurationIdentity === undefined
        ? inspection.public.complete
        : inspection.identity !== activeConfigurationIdentity,
  });
  const operations: OperationRegistry = createOperationRegistry({
    runtimeController,
    logger,
    run:
      options.runOperation ??
      createMaintenanceOperationRunner(paths, logger, configuration, { claudeDiagnostics }),
    ...options.operationRegistry,
  });
  const maintenanceState = createMaintenanceStateStore(paths);
  const maintenanceTicker = createMaintenanceTicker({
    submitOperation: (request) => operations.create(request),
    waitForOperation: (operationId, signal) =>
      waitForOperationTerminal(operations, operationId, signal),
    loadDreamWatermark: (latestDueDate) => {
      const workspace = configuration.resolveRuntime().settings.workspace;
      return maintenanceState.loadOrBootstrap(workspace, latestDueDate);
    },
    recordDreamSuccess: (targetDate) => maintenanceState.recordDreamSuccess(targetDate),
    isConfigurationReady: () => {
      try {
        return configuration.inspect().public.complete;
      } catch {
        return false;
      }
    },
    logger,
    ...options.maintenanceTicker,
  });
  const adminAuthentication = createAdminAuthentication({
    now: adminOptions?.now,
    protect: (values) => logger.protect(values),
  });

  const addError = (code: string) => {
    mutable.recentErrors = [...mutable.recentErrors, { code, at: new Date().toISOString() }].slice(-10);
  };

  const status = (): DaemonStatus => ({
    instanceId,
    supervision: { mode: runtimeController.supervisionMode },
    process: {
      pid: process.pid,
      state: runtimeController.isAccepting() ? 'running' : 'stopping',
      startedAt: startedAt.toISOString(),
      uptimeMs: Math.max(0, Date.now() - startedAt.getTime()),
    },
    runtime: {
      kind: RUNTIME_KIND,
      state: runtimeController.isAccepting() ? mutable.runtimeState : 'draining',
    },
    productVersion,
    slack: {
      state: mutable.slackState,
      attempts: mutable.slackAttempts,
      nextRetryAt: mutable.nextRetryAt,
    },
    agent: {
      backend: mutable.backend,
      model: mutable.model,
    },
    admin: {
      ...mutable.admin,
      error: mutable.admin.error && { ...mutable.admin.error },
    },
    activeWorkCount: runtimeController.activeCount(),
    recentErrors: [...mutable.recentErrors],
  });

  const control = createDaemonControl({
    getStatus: status,
    getRuntimeAdmin: () =>
      status().runtime.state === 'ready' ? runtime?.admin : undefined,
    getOverview: async () => {
      const diagnostics = await runDiagnostics(paths, {
        daemonStatus: status(),
        activeSettings,
        homeDir: options.homeDir,
      });
      const jobs = scheduledJobStore.list();
      const pending = jobs.filter(({ status: jobStatus }) => jobStatus === 'pending');
      return {
        schemaVersion: 1,
        host: {
          hostname: os.hostname(),
          platform: process.platform,
          architecture: process.arch,
        },
        daemon: status(),
        diagnostics,
        scheduler: {
          total: jobs.length,
          pending: pending.length,
          running: jobs.filter(({ status: jobStatus }) => jobStatus === 'running').length,
          failed: jobs.filter(({ status: jobStatus }) => jobStatus === 'failed').length,
          nextRunAt:
            pending.length === 0
              ? null
              : new Date(Math.min(...pending.map(({ nextRunAt }) => nextRunAt))).toISOString(),
        },
      };
    },
    getSystem: async () => ({
      schemaVersion: 1,
      daemon: status(),
      launchAgent: {
        ...(await (options.inspectLaunchAgent?.() ??
          inspectLaunchAgent({ skyHome: paths, homeDir: options.homeDir }))),
        supported: process.platform === 'darwin',
      },
      capabilities: {
        update: 'unsupported',
        rollback: 'unsupported',
      },
    }),
    issueAdminLogin: () => {
      if (mutable.admin.state !== 'listening') throw new ControlError('admin_unavailable');
      return {
        ...adminAuthentication.issueLoginToken(),
        host: mutable.admin.host,
        port: mutable.admin.port,
      };
    },
    requestRestart: () => {
      const result = runtimeController.requestRestart(() => {
        try {
          configuration.resolveRuntime();
          return undefined;
        } catch (error) {
          if (error instanceof ConfigurationError) {
            return { code: error.code, message: error.message };
          }
          throw error;
        }
      });
      return result.ok
        ? { ok: true, instanceId }
        : { ok: false, code: result.code, message: result.message };
    },
    operations,
    logger,
    protectSensitiveValues: (values) => logger.protect(values),
    getDiagnostics: () =>
      runDiagnostics(paths, {
        daemonStatus: status(),
        activeSettings,
        homeDir: options.homeDir,
      }),
    getWorkspacePrompts: () =>
      inspectWorkspacePrompts(configuration.inspect().public.settings.workspace),
    connections,
    configuration: {
      get: () => controlConfiguration(configuration.inspect()),
      patch: (expectedRevision, patch) => {
        const updated = controlConfiguration(configuration.patch(expectedRevision, patch));
        connections.invalidate('agent');
        return updated;
      },
      setSecret: (name, value) => {
        const updated = controlConfiguration(configuration.setSecret(name, value));
        connections.invalidate(connectionTargetForSecret(name));
        return updated;
      },
      deleteSecret: (name) => {
        const updated = controlConfiguration(configuration.deleteSecret(name));
        connections.invalidate(connectionTargetForSecret(name));
        return updated;
      },
    },
    host: {
      identity: () =>
        hostServer
          ? hostServer.identity()
          : {
              protocolVersion: HOST_PROTOCOL_VERSION,
              hostId,
              hostname: os.hostname(),
              productVersion,
              port: 0,
              tailscaleIps: detectTailscaleIps(hostApiOptions?.interfaces),
              magicDnsName: null,
            },
      provisionLocalToken: (name) => {
        if (!hostServer) throw new ControlError('host_unavailable');
        const currentIdentity = hostServer.identity();
        const provisioned = hostAuth.provisionLocalDevice(name);
        return {
          device: provisioned.device,
          token: provisioned.token,
          hostId: currentIdentity.hostId,
          hostname: currentIdentity.hostname,
          port: currentIdentity.port,
          endpoint: `http://127.0.0.1:${currentIdentity.port}`,
        };
      },
      createPairingCode: (label) => {
        if (!hostServer) throw new ControlError('host_unavailable');
        const currentIdentity = hostServer.identity();
        return hostAuth.createPairingCode({
          hostId: currentIdentity.hostId,
          hostname: currentIdentity.hostname,
          port: currentIdentity.port,
          endpoints: hostServer.endpoints(),
          ...(label !== undefined ? { label } : {}),
        });
      },
      listDevices: () => hostAuth.listDevices(),
      revokeDevice: (deviceId) => {
        const revoked = hostAuth.revokeDevice(deviceId);
        if (revoked) {
          hostServer?.disconnectDevice(deviceId);
        }
        return revoked;
      },
    },
  });

  let controlServer: ControlServer;
  let tccValidation: TccValidation | undefined;
  try {
    tccValidation = createTccValidation({ paths, configuration, runtimeController });
  } catch {
    logger.log('error', 'validation', 'TCC validation disabled: invalid private tcc-validation.json configuration.');
  }
  try {
    controlServer = await startControlServer(paths.socketFile, control, tccValidation);
  } catch (error) {
    hostAuth.close();
    scheduledJobStore.close();
    logger.log('error', 'control', error instanceof Error ? error.message : String(error));
    throw error;
  }
  logger.log('info', 'daemon', 'Control interface started.');

  if (hostApiOptions) {
    try {
      hostServer = await startHostHttpServer({
        host: hostApiOptions.host,
        port: hostApiOptions.port,
        hostId,
        productVersion,
        control,
        hostAuth,
        eventBus,
        getConversationService: () =>
          status().runtime.state === 'ready' ? runtime?.conversationService : undefined,
        interfaces: hostApiOptions.interfaces,
        detectMagicDnsName: hostApiOptions.detectMagicDnsName,
        onBindWarning: (bindHost, error) => {
          const reason = error instanceof Error ? error.message : String(error);
          logger.log('warn', 'host', `Host API could not bind to ${bindHost}: ${reason}`);
        },
      });
      logger.log(
        'info',
        'host',
        `Host API started on ${hostServer.hosts.join(', ')}:${hostServer.port}.`,
      );
    } catch (error) {
      addError('host_bind_failed');
      const reason =
        error instanceof Error && 'code' in error ? String(error.code) : 'unknown_error';
      logger.log(
        'error',
        'host',
        `host_bind_failed: Host API could not bind (${reason}).`,
      );
    }
  }

  let adminServer: AdminHttpServer | undefined;
  if (adminOptions) {
    try {
      adminServer = await startAdminHttpServer({
        host: adminHost,
        port: adminPort,
        control,
        authentication: adminAuthentication,
        assets: adminOptions.assets,
      });
      mutable.admin = {
        state: 'listening',
        host: adminServer.host,
        port: adminServer.port,
        error: null,
      };
      logger.log(
        'info',
        'admin',
        `Admin gateway started on ${adminServer.host}:${adminServer.port}.`,
      );
    } catch (error) {
      mutable.admin = {
        state: 'failed',
        host: adminHost,
        port: adminPort,
        error: { code: 'admin_bind_failed' },
      };
      addError('admin_bind_failed');
      const reason =
        error instanceof Error && 'code' in error ? String(error.code) : 'unknown_error';
      logger.log(
        'error',
        'admin',
        `admin_bind_failed: Admin gateway could not bind to ${adminHost}:${adminPort} (${reason}).`,
      );
    }
  }

  maintenanceTicker.start();

  const startRuntime = options.startRuntime ?? startBotRuntime;
  const runtimeTask = (async () => {
    let settings: Settings;
    try {
      const resolved = configuration.resolveRuntime();
      settings = resolved.settings;
      activeConfigurationRevision = resolved.revision;
      activeConfigurationIdentity = resolved.identity;
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
      mutable.runtimeState = 'needs_configuration';
      mutable.slackState = 'not_configured';
      addError(error.code);
      logger.log('warn', 'settings', error.message);
      await waitForAbort(runtimeController.drainingSignal);
      return;
    }

    activeSettings = settings;

    mutable.backend = settings.agentBackend;
    mutable.model = settings.model;
    logger.protect([
      settings.slack.botToken,
      settings.slack.appToken,
      settings.claudeAgentSdk?.oauthToken ?? '',
    ]);

    runtime = await startRuntime(settings, runtimeController, paths, scheduledJobStore, {
      ...options.runtimeDependencies,
      eventBus,
      claudeDiagnostics,
      backoff: options.backoff,
      random: options.random,
      onSlackStatus: (slack) => {
        mutable.slackState = slack.state;
        mutable.slackAttempts = slack.attempts;
        mutable.nextRetryAt = slack.nextRetryAt;
      },
      onSlackError: (error) => {
        addError('slack_startup_failed');
        logger.log('error', 'slack', `Slack connection failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    });
    mutable.runtimeState = 'ready';
    logger.log('info', 'runtime', 'Agent runtime started.');
    await waitForAbort(runtimeController.drainingSignal);
  })().catch((error) => {
    addError('internal_error');
    logger.log('error', 'daemon', error instanceof Error ? error.message : String(error));
    throw error;
  });

  const lifecycleTask = (async () => {
    let runtimeError: unknown;
    try {
      await runtimeTask;
    } catch (error) {
      runtimeError = error;
      runtimeController.requestStop();
    }

    mutable.runtimeState = 'draining';
    mutable.nextRetryAt = null;
    await maintenanceTicker.stop();
    const drain = await runtimeController.drain();
    if (drain.timedOut) {
      addError('drain_timeout');
      logger.log('warn', 'runtime', 'Drain deadline exceeded; aborting remaining activity.');
      operations.cancelActive();
      maintenanceTicker.abandonScheduledDream();
    } else {
      await maintenanceTicker.waitForScheduledDream();
    }
    await runtime?.close();
    runtime = undefined;
    scheduledJobStore.close();
    mutable.slackState = 'stopped';
    if (adminServer) {
      await adminServer.close();
      adminServer = undefined;
      mutable.admin = { ...mutable.admin, state: 'stopped' };
    }
    if (hostServer) {
      await hostServer.close();
      hostServer = undefined;
    }
    await controlServer.close();
    hostAuth.close();
    runtimeController.finish();
    logger.log('info', 'daemon', 'Daemon stopped.');
    if (runtimeError) throw runtimeError;
  })();

  return {
    paths,
    control,
    status,
    ...(hostServer
      ? {
          hostApi: {
            port: hostServer.port,
            hosts: hostServer.hosts,
            identity: () => hostServer!.identity(),
          },
        }
      : {}),
    finished: lifecycleTask,
    createConversation(conversationOptions) {
      if (!runtime || status().runtime.state !== 'ready') throw new Error('Sky runtime is not ready.');
      return runtime.createConversation(conversationOptions);
    },
    getConversation(id) {
      if (!runtime || status().runtime.state !== 'ready') throw new Error('Sky runtime is not ready.');
      return runtime.getConversation(id);
    },
    async runTurn(conversationId, text, turnOptions) {
      if (!runtime || status().runtime.state !== 'ready') return { kind: 'interrupted' };
      return runtime.runTurn(conversationId, text, turnOptions);
    },
    close() {
      runtimeController.requestStop();
      return lifecycleTask;
    },
  };
}
