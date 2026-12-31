import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { AgentBackend } from '../agents/backend/types.js';
import {
  startBotRuntime,
  type BotRuntime,
  type BotRuntimeOptions,
} from '../bot.js';
import {
  ConfigurationError,
  createConfiguration,
  type ConfigurationInspection,
} from '../configuration.js';
import {
  createRuntimeController,
  type RuntimeController,
  type SupervisionMode,
} from '../runtime/controller.js';
import { prepareConversationStorage } from '../conversation/storage-migration.js';
import { createHostEventBus } from '../conversation/events.js';
import { openConversationStore } from '../conversation/store.js';
import type {
  ConversationRecord,
  ConversationTurnOptions,
  ConversationTurnResult,
  CreateConversationOptions,
} from '../conversation/types.js';
import { createApnsSender, type PushSender } from '../push/apns.js';
import { readPushCredentials } from '../push/credentials.js';
import { createPushNotifier } from '../push/notifier.js';
import type { Settings } from '../settings.js';
import {
  createSkyHome,
  prepareSkyHome,
  type SkyHome,
} from '../sky-home.js';
import { ControlError, createDaemonControl, type DaemonControl } from './control.js';
import { startControlServer, type ControlServer } from './control-uds.js';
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
import type {
  DaemonStatus,
  HostGatewayStatus,
  RuntimeState,
} from './types.js';
import { runDiagnostics } from '../diagnostics.js';
import { openScheduledJobStore } from '../scheduler/store.js';
import type { ScheduledJobStore } from '../scheduler/types.js';
import { inspectWorkspacePrompts } from '../workspace-prompts.js';
import {
  inspectWorkspaceMemory,
  readWorkspaceMemoryFile,
} from '../workspace-memory.js';
import {
  L2_MEMORY_CURSOR_META_KEY,
  parseMemoryCursorSeq,
} from '../agents/memory/agent.js';
import {
  connectionTargetForSecret,
  createConnections,
  type ConnectionsOptions,
} from '../connections.js';
import {
  createModelCatalog,
  type ModelCatalogOptions,
} from '../model-catalog.js';
import { createSkydClaudeDiagnostics } from './claude-diagnostics.js';
import { PRODUCT_VERSION } from '../product-version.js';
import { RUNTIME_KIND } from '../runtime-identity.js';
import { resolveAppBundlePath, type installAppUpdate } from '../app-update.js';
import { createAppUpdater } from './app-updater.js';
import { createTccValidation, type TccValidation } from './tcc-validation.js';
import { openHostAuthStore } from './host-auth.js';
import { startHostHttpServer, type HostHttpServer } from './host-http.js';
import {
  DEFAULT_HOST_PORT,
  HOST_PROTOCOL_VERSION,
  type HostIdentity,
} from './host-types.js';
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
  runtimeDependencies?: Pick<BotRuntimeOptions, 'createSession' | 'scheduler'>;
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
  hostApi?:
    | false
    | {
        host?: string;
        port?: number;
        now?: () => number;
        interfaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
        detectMagicDnsName?: () => Promise<string | null>;
      };
  pushSender?: PushSender;
  connections?: Omit<ConnectionsOptions, 'homeDir'>;
  modelCatalog?: Omit<ModelCatalogOptions, 'homeDir' | 'skyHome'>;
  configurationEnv?: NodeJS.ProcessEnv;
  appUpdate?: {
    appPath?: string;
    releaseBaseUrl?: string;
    install?: typeof installAppUpdate;
  };
};

function parseHostPortEnv(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : undefined;
}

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
  backend: AgentBackend | null;
  model: string | null;
  host: HostGatewayStatus;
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
  const hostApiOptions = options.hostApi === false ? undefined : (options.hostApi ?? {});
  const requestedHostPort =
    hostApiOptions?.port ?? parseHostPortEnv(process.env.SKY_HOST_PORT) ?? DEFAULT_HOST_PORT;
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
    backend: null,
    model: null,
    host: {
      state: hostApiOptions ? 'starting' : 'stopped',
      hostId,
      hosts: [],
      port: hostApiOptions ? requestedHostPort : 0,
      tailscaleIps: [],
      magicDnsName: null,
      error: null,
    },
    recentErrors: [],
  };
  let activeSettings: Settings | undefined;
  let activeConfigurationRevision: number | null = null;
  let activeConfigurationIdentity: string | undefined;
  let runtime: BotRuntime | undefined;
  const pushNotifier = createPushNotifier({
    hostId,
    eventBus,
    sender: options.pushSender ?? createApnsSender(),
    readCredentials: () => readPushCredentials(paths),
    listTargets: () => hostAuth.listPushTargets(),
    removeToken: (token) => hostAuth.removePushToken(token),
    getConversation: (id) => runtime?.conversationService.getConversation(id),
    log: (level, message) => logger.log(level, 'push', message),
  });
  const configuration = createConfiguration(paths, { env: options.configurationEnv });
  const connections = createConnections(configuration, {
    homeDir: options.homeDir ?? os.homedir(),
    skyHome: paths,
    ...options.connections,
    claudeDiagnostics,
  });
  const modelCatalog = createModelCatalog(configuration, {
    skyHome: paths,
    homeDir: options.homeDir ?? os.homedir(),
    ...options.modelCatalog,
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
      createMaintenanceOperationRunner(paths, logger, configuration, {
        claudeDiagnostics,
        getConversationStore: () => runtime?.conversationStore,
      }),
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
    loadWeeklyReflectionWatermark: (latestDueWeek) => {
      const workspace = configuration.resolveRuntime().settings.workspace;
      return maintenanceState.loadOrBootstrapWeeklyReflection(workspace, latestDueWeek);
    },
    recordWeeklyReflectionSuccess: (targetKey, result) => {
      maintenanceState.recordWeeklyReflectionSuccess(targetKey);
      if (
        mutable.runtimeState === 'ready' &&
        runtime &&
        result !== null &&
        typeof result === 'object' &&
        'checkinMessage' in result &&
        typeof result.checkinMessage === 'string' &&
        result.checkinMessage.trim().length > 0
      ) {
        const checkinMessage = result.checkinMessage.trim();
        try {
          runtime.conversationService.deliverProactiveMessage({
            text: checkinMessage,
            deltaKind: 'proactive_delivered',
            sourceId: `reflection:weekly:${targetKey}`,
            deltaSummary: `[주간 회고 체크인 ${targetKey}] ${checkinMessage.slice(0, 600)}`,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          logger.log(
            'warn',
            'maintenance',
            `Weekly reflection checkin delivery failed for ${targetKey} (${reason}).`,
          );
        }
      }
    },
    loadMonthlyReflectionWatermark: (latestDueMonth) => {
      const workspace = configuration.resolveRuntime().settings.workspace;
      return maintenanceState.loadOrBootstrapMonthlyReflection(workspace, latestDueMonth);
    },
    recordMonthlyReflectionSuccess: (targetKey) =>
      maintenanceState.recordMonthlyReflectionSuccess(targetKey),
    checkSegmentRollover: (currentTime) => {
      if (mutable.runtimeState !== 'ready') return;
      return runtime?.segmentSteward?.checkAndRolloverMain(currentTime);
    },
    hasPendingMemoryWork: (currentTime, memoryIdleMs) => {
      const store = runtime?.conversationStore;
      if (!store) return false;
      const main = store.getMainConversation();
      if (runtime?.conversationService?.getActiveTurn(main.id)) {
        return false;
      }
      const cursorSeq = parseMemoryCursorSeq(store.getMeta(L2_MEMORY_CURSOR_META_KEY));
      const pending = store.listMessagesForMemory({ afterSeq: cursorSeq });
      if (pending.length === 0) return false;
      const latestPendingAt = pending[pending.length - 1]!.createdAt;
      const activeSegment = runtime?.conversationService?.getActiveSegment(main.id);
      const lastActivityAt = Math.max(
        latestPendingAt,
        main.lastMessageAt ?? 0,
        activeSegment?.lastTurnAt ?? 0,
      );
      return currentTime - lastActivityAt >= memoryIdleMs;
    },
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
    agent: {
      backend: mutable.backend,
      model: mutable.model,
    },
    host: {
      ...mutable.host,
      hosts: [...mutable.host.hosts],
      tailscaleIps: [...mutable.host.tailscaleIps],
      error: mutable.host.error && { ...mutable.host.error },
    },
    activeWorkCount: runtimeController.activeCount(),
    recentErrors: [...mutable.recentErrors],
  });

  const appUpdater = createAppUpdater({
    appPath:
      options.appUpdate?.appPath ??
      (RUNTIME_KIND === 'standalone' && runtimeController.supervisionMode === 'launchd'
        ? resolveAppBundlePath(process.execPath)
        : undefined),
    currentVersion: productVersion,
    releaseBaseUrl: options.appUpdate?.releaseBaseUrl ?? process.env.SKY_RELEASE_BASE_URL,
    activeWorkCount: () => runtimeController.activeCount(),
    requestRestart: () => runtimeController.requestRestart(),
    log: (level, message) => logger.log(level, 'app-update', message),
    ...(options.appUpdate?.install ? { install: options.appUpdate.install } : {}),
  });

  const control = createDaemonControl({
    getStatus: status,
    appUpdater,
    getRuntimeAdmin: () =>
      status().runtime.state === 'ready' ? runtime?.admin : undefined,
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
    getWorkspaceMemory: () =>
      inspectWorkspaceMemory(configuration.inspect().public.settings.workspace),
    readWorkspaceMemoryFile: (relativePath) =>
      readWorkspaceMemoryFile(configuration.inspect().public.settings.workspace, relativePath),
    connections,
    models: {
      list: (listOptions) => modelCatalog.list(listOptions),
    },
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
        modelCatalog.invalidate('claude-agent-sdk');
        return updated;
      },
      deleteSecret: (name) => {
        const updated = controlConfiguration(configuration.deleteSecret(name));
        connections.invalidate(connectionTargetForSecret(name));
        modelCatalog.invalidate('claude-agent-sdk');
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
    await pushNotifier.close();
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
        port: requestedHostPort,
        hostId,
        productVersion,
        control,
        hostAuth,
        eventBus,
        getConversationService: () =>
          status().runtime.state === 'ready' ? runtime?.conversationService : undefined,
        interfaces: hostApiOptions.interfaces,
        detectMagicDnsName: hostApiOptions.detectMagicDnsName,
        pushPresence: pushNotifier.presence,
        onBindWarning: (bindHost, error) => {
          const reason = error instanceof Error ? error.message : String(error);
          logger.log('warn', 'host', `Host API could not bind to ${bindHost}: ${reason}`);
        },
      });
      mutable.host = {
        state: 'listening',
        hostId,
        hosts: [...hostServer.hosts],
        port: hostServer.port,
        tailscaleIps: [...hostServer.tailscaleIps],
        magicDnsName: hostServer.magicDnsName,
        error: null,
      };
      logger.log(
        'info',
        'host',
        `Host API started on ${hostServer.hosts.join(', ')}:${hostServer.port}.`,
      );
    } catch (error) {
      mutable.host = {
        state: 'failed',
        hostId,
        hosts: [],
        port: requestedHostPort,
        tailscaleIps: detectTailscaleIps(hostApiOptions.interfaces),
        magicDnsName: null,
        error: { code: 'host_bind_failed' },
      };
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
      addError(error.code);
      logger.log('warn', 'settings', error.message);
      await waitForAbort(runtimeController.drainingSignal);
      return;
    }

    activeSettings = settings;

    mutable.backend = settings.agentBackend;
    mutable.model = settings.model;
    logger.protect([settings.claudeAgentSdk?.oauthToken ?? '']);

    runtime = await startRuntime(settings, runtimeController, paths, scheduledJobStore, {
      ...options.runtimeDependencies,
      eventBus,
      claudeDiagnostics,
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
    if (hostServer) {
      await hostServer.close();
      hostServer = undefined;
      mutable.host = { ...mutable.host, state: 'stopped' };
    }
    await controlServer.close();
    await pushNotifier.close();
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
