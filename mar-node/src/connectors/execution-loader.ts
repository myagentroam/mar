import { appendSearchPath } from '../node-execution-environment.js';
import { connectorCatalogExtension, type ConnectorCatalogEntry } from './execution-catalog.js';
import { combineExecutionExtensions } from '../runner/mar-agent/execution-extensions.js';
import { connectorSkillName } from './store.js';
import { hostedConnectorDirectory } from './version-reference.js';
import { access, constants, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentError } from '@myagentroam/agent';
import type { ModelCredentialProvider } from '@myagentroam/agent';
import type { LocalAgentExecutionExtensions, ToolExecutionContext } from '@myagentroam/agent/host';
import {
  acquireCredential,
  appendCredentialHeaders,
  requestHttp
} from '@myagentroam/agent/host/network';
import {
  connectorManifestSchema,
  type ConnectorCredentialBinding,
  type ConnectorManifest,
  type ConnectorScene,
  type PreparedConnector,
  type RuntimeCredentialTicket
} from '@myagentroam/protocol';
import type { ConnectorVersionReference } from './sync.js';
import {
  ConnectorCredentialIpcService,
  type ConnectorCredentialResolver
} from './credential-ipc-service.js';
import type { ConnectorCredentialProviderContext } from '../runner/mar-agent/runtime-model-factory.js';
import { nodeLog } from '../operational.js';

const CONNECTOR_RUNTIME_API_VERSION = 1;

export interface ConnectorActivationContext {
  readonly manifest: ConnectorManifest;
  readonly config: Readonly<Record<string, string | boolean>>;
  readonly credentials: {
    get(
      name: string
    ): Promise<
      | { readonly type: 'API_KEY' | 'SOCKS5_URL'; readonly value: string }
      | { readonly type: 'CODEX_OAUTH'; readonly value: ModelCredentialProvider }
    >;
  };
  readonly host: {
    readonly network: {
      readonly requestHttp: typeof requestHttp;
      readonly acquireCredential: typeof acquireCredential;
      readonly appendCredentialHeaders: typeof appendCredentialHeaders;
    };
    readonly image?: {
      readonly sessionDirectory: string;
      readonly displayDirectory?: string;
      readImage(
        path: string,
        execution: ToolExecutionContext
      ): Promise<{ readonly mimeType: string; readonly data: Buffer }>;
    };
  };
  onDispose(cleanup: () => void | Promise<void>): void;
}

export interface ConnectorExecutionLoaderOptions {
  readonly credentialIpc: ConnectorCredentialIpcService;
  readonly resolveStaticCredential: ConnectorCredentialResolver;
  readonly createCodexProvider: (
    ticket: RuntimeCredentialTicket,
    context: ConnectorCredentialProviderContext
  ) => ModelCredentialProvider;
  readonly commandRoot?: string;
}

export interface ConnectorExecutionLoadContext {
  readonly scene: ConnectorScene;
  readonly runtimeScopeId: string;
  readonly executionId: string;
  readonly references: readonly ConnectorVersionReference[];
  readonly signal: AbortSignal;
  readonly sessionDirectory: string;
  readonly displayDirectory?: string;
  readonly readImage: (
    imagePath: string,
    execution: ToolExecutionContext
  ) => Promise<{ readonly mimeType: string; readonly data: Buffer }>;
  readonly commandEnvironment?: Readonly<Record<string, string>>;
  readonly reservedCommandNames?: readonly string[];
}

export interface LoadedConnectorExecution {
  readonly extensions: LocalAgentExecutionExtensions;
  readonly environment: Readonly<Record<string, string>>;
  readonly commandPath?: string;
  readonly diagnostics: readonly ConnectorActivationDiagnostic[];
  dispose(): Promise<void>;
}

export interface ConnectorActivationDiagnostic {
  readonly packageId: string;
  readonly version: string;
  readonly code: 'CONNECTOR_ACTIVATION_FAILED';
}

interface ActiveConnector {
  readonly prepared: PreparedConnector;
  readonly manifest: ConnectorManifest;
  readonly reference: ConnectorVersionReference;
}

/** Activates only admitted, exact-version connector references for one MAR Agent execution. */
export class ConnectorExecutionLoader {
  constructor(private readonly options: ConnectorExecutionLoaderOptions) {}

  async load(
    prepared: readonly PreparedConnector[],
    context: ConnectorExecutionLoadContext
  ): Promise<LoadedConnectorExecution> {
    const references = [...context.references];
    const cleanups: (() => void | Promise<void>)[] = [];
    const credentialRegistrations: { release(): Promise<void> }[] = [];
    const credentialProviders: ModelCredentialProvider[] = [];
    const codexProviders = new Map<string, ModelCredentialProvider>();
    const diagnostics: ConnectorActivationDiagnostic[] = [];
    let commandDirectory: string | undefined;
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled([
        ...credentialRegistrations.map((registration) => registration.release()),
        ...cleanups.reverse().map((cleanup) => Promise.resolve().then(cleanup)),
        ...credentialProviders.map((provider) => provider.close()),
        ...(commandDirectory === undefined
          ? []
          : [rm(commandDirectory, { recursive: true, force: true })]),
        ...references.map((reference) => reference.release())
      ]);
    };

    try {
      context.signal.throwIfAborted();
      const active = resolveActiveConnectors(prepared, references, context.scene);
      const accepted = {
        tools: new Set<string>(['connector_load']),
        commands: new Set((context.reservedCommandNames ?? []).map(normalizeCommandName)),
        handles: new Set<string>(),
        environment: {} as Record<string, string>
      };
      const allExtensions: LocalAgentExecutionExtensions[] = [];
      const entries: ConnectorCatalogEntry[] = [];
      // No package wins a duplicate command by activation order. Validate the entire trusted
      // projection before starting any package, then publish each successful scope atomically.
      const owners = new Map<string, string>();
      const conflicts = new Set<string>();
      for (const { manifest, prepared: selection, reference } of active) {
        validateManifest(manifest, selection, reference);
        if (
          context.scene !== 'RUN' &&
          manifest.scripts?.length &&
          (context.scene !== 'HOSTED' || manifest.credentials || manifest.configSchema)
        )
          throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
        validateConnectorConfiguration(manifest, selection);
        const claims = [
          'connector:' + (selection.sourceId ?? manifest.id),
          ...(manifest.skills ?? []).map(
            (skill) => 'skill:' + connectorSkillName(selection.sourceId ?? manifest.id, skill.name)
          ),
          ...(manifest.tools ?? []).map((tool) =>
            normalizeCommandName(typeof tool === 'string' ? tool : tool.name)
          ),
          ...(manifest.scripts ?? []).flatMap((s) => [
            normalizeCommandName(s.name),
            'env:' + connectorHandleEnvironmentName(s.name)
          ])
        ];
        for (const name of claims) {
          const owner = owners.get(name);
          if (owner !== undefined) {
            conflicts.add(owner);
            conflicts.add(manifest.id);
          }
          owners.set(name, manifest.id);
        }
      }
      for (const { prepared: selection, manifest, reference } of active) {
        context.signal.throwIfAborted();
        const tools = new Set(accepted.tools),
          commands = new Set(accepted.commands);
        const handleEnvironmentNames = new Set(accepted.handles);
        const environment: Record<string, string> = {};
        const commandFiles: { name: string; file: string }[] = [];
        const cleanupOffset = cleanups.length,
          registrationOffset = credentialRegistrations.length,
          providerOffset = credentialProviders.length;
        const wrappers: string[] = [];
        try {
          if (conflicts.has(manifest.id)) throw connectorError('CONNECTOR_NAME_CONFLICT');
          const credentialValues = new Map<string, ConnectorCredentialBinding>();
          for (const [name, binding] of Object.entries(selection.credentialBindings ?? {}))
            credentialValues.set(name, binding);
          const fields = activeConfigProperties(manifest, selection);
          // Only built-ins consume this derived flag. Uploaded scripts own their public field names.
          const runtimeConfig = {
            ...selection.config,
            ...(!manifest.id.startsWith('custom-') &&
            credentialValues.get('proxy')?.type === 'SOCKS5_URL'
              ? { hasSocks5Url: true }
              : {})
          };
          const getCredential = async (name: string, requestSignal = context.signal) => {
            const signal = AbortSignal.any([context.signal, requestSignal]);
            const declaration = manifest.credentials?.[name];
            const binding = credentialValues.get(name);
            if (declaration === undefined || binding === undefined)
              throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
            if (declaration.type !== binding.type)
              throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
            const activeField = fields.get(declaration.field);
            if (activeField === undefined) throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
            if (binding.type === 'CODEX_OAUTH') {
              const ticketBinding = binding.ticket.connector;
              if (ticketBinding === undefined)
                throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
              const key = `${selection.instanceId}\0${name}`;
              let provider = codexProviders.get(key);
              if (provider === undefined) {
                provider = this.options.createCodexProvider(binding.ticket, {
                  runtimeScopeId: context.runtimeScopeId,
                  executionId: context.executionId,
                  scene: context.scene,
                  instanceId: selection.instanceId,
                  bindingRevision: selection.bindingRevision,
                  ...(ticketBinding.conversationId === undefined
                    ? {}
                    : { conversationId: ticketBinding.conversationId }),
                  ...(ticketBinding.templateId === undefined
                    ? {}
                    : { templateId: ticketBinding.templateId })
                });
                codexProviders.set(key, provider);
                credentialProviders.push(provider);
              }
              return { type: 'CODEX_OAUTH' as const, value: provider };
            }
            const response = await this.options.resolveStaticCredential(
              {
                name,
                ticket: binding.ticket,
                runtimeScopeId: context.runtimeScopeId,
                executionId: context.executionId
              },
              signal
            );
            if (response.type !== binding.type)
              throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
            return response;
          };
          const activationContext: ConnectorActivationContext = {
            manifest,
            config: Object.freeze(runtimeConfig),
            credentials: { get: getCredential },
            host: {
              network: {
                requestHttp,
                acquireCredential,
                appendCredentialHeaders
              },
              image: {
                sessionDirectory: context.sessionDirectory,
                ...(context.displayDirectory === undefined
                  ? {}
                  : { displayDirectory: context.displayDirectory }),
                readImage: (imagePath: string, execution) => context.readImage(imagePath, execution)
              }
            },
            onDispose: (cleanup) => cleanups.push(cleanup)
          };
          let extensions: LocalAgentExecutionExtensions = {};
          if (manifest.entry !== undefined) {
            const entryPath = resolvePackageFile(reference.directory, manifest.entry);
            const module = (await import(pathToFileURL(entryPath).href)) as {
              default?: (
                input: ConnectorActivationContext
              ) => LocalAgentExecutionExtensions | Promise<LocalAgentExecutionExtensions>;
            };
            if (typeof module.default !== 'function')
              throw connectorError('CONNECTOR_ACTIVATION_INVALID');
            context.signal.throwIfAborted();
            extensions = await module.default(activationContext);
            context.signal.throwIfAborted();
            validateExtensionTools(extensions, manifest, tools, commands);
          }
          const hosted = context.scene === 'HOSTED';
          const summaries = [];
          for (const script of manifest.scripts ?? []) {
            const normalizedName = normalizeCommandName(script.name);
            if (
              commands.has(normalizedName) ||
              (manifest.id.startsWith('custom-') &&
                (await shadowsCommand(
                  script.name,
                  context.commandEnvironment?.PATH ?? process.env.PATH ?? ''
                )))
            )
              throw connectorError('CONNECTOR_NAME_CONFLICT');
            commands.add(normalizedName);
            const handleVariable = connectorHandleEnvironmentName(script.name);
            if (handleEnvironmentNames.has(handleVariable))
              throw connectorError('CONNECTOR_NAME_CONFLICT');
            handleEnvironmentNames.add(handleVariable);
            const scriptPath = resolvePackageFile(reference.directory, script.file);
            // Hosted commands use the sandbox interpreter and read-only mount, never Host PATH or credential IPC.
            const invocation = hosted
              ? [
                  ...(await commandInterpreter(scriptPath)),
                  hostedConnectorDirectory(manifest.id) + '/' + script.file
                ]
                  .map(quoteShellArgument)
                  .join(' ')
              : script.name;
            summaries.push({ name: invocation, description: script.description });
            if (hosted) continue;
            const allowedNames = script.credentials.filter((name) => {
              const credential = manifest.credentials?.[name];
              return (
                credentialValues.has(name) &&
                credential !== undefined &&
                fields.has(credential.field)
              );
            });
            if (Object.keys(runtimeConfig).length > 0 || allowedNames.length > 0) {
              const registration = await this.options.credentialIpc.register({
                config: runtimeConfig,
                allowedNames,
                resolve: async (name, signal) => {
                  const credential = await getCredential(name, signal);
                  if (credential.type === 'CODEX_OAUTH')
                    throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
                  return credential;
                }
              });
              credentialRegistrations.push(registration);
              environment.NODE_CONNECTOR_ENDPOINT = registration.endpoint;
              environment[handleVariable] = registration.handle;
            }
            if (commandDirectory === undefined)
              commandDirectory = await mkdtemp(
                path.join(this.options.commandRoot ?? tmpdir(), 'mar-connector-commands-')
              );
            commandFiles.push({ name: script.name, file: scriptPath });
          }
          if (commandFiles.length)
            await writeCommandWrappers(commandDirectory!, commandFiles, wrappers);
          context.signal.throwIfAborted();
          // Only the pinned package supplies file roots. The SDK sees discovery data, never configuration or tickets.
          // Connector grants belong to the root execution, regardless of package defaults.
          allExtensions.push({
            ...extensions,
            tools: (extensions.tools ?? []).map((tool) => ({ ...tool, agentScope: 'ROOT_ONLY' }))
          });
          entries.push({
            name: selection.sourceId ?? manifest.id,
            description: manifest.description ?? manifest.name,
            revision: JSON.stringify([
              reference.package.contentHash,
              selection.instanceId,
              selection.bindingRevision
            ]),
            directory: reference.directory,
            ...(hosted ? { displayDirectory: hostedConnectorDirectory(manifest.id) } : {}),
            setup: manifest.setup === true,
            skills: (manifest.skills ?? []).map(({ name, requiredTools }) => ({
              name: connectorSkillName(selection.sourceId ?? manifest.id, name),
              directory: name,
              requiredTools
            })),
            commands: summaries,
            tools: (manifest.tools ?? [])
              .map((tool) =>
                typeof tool === 'string' ? { name: tool, exposure: 'direct' as const } : tool
              )
              .filter((tool) => extensions.tools?.some((active) => active.name === tool.name))
          });
          Object.assign(accepted.environment, environment);
          Object.assign(accepted, { tools, commands, handles: handleEnvironmentNames });
        } catch {
          if (context.signal.aborted) context.signal.throwIfAborted();
          const failedCleanups = cleanups.splice(cleanupOffset).reverse();
          const failedRegistrations = credentialRegistrations.splice(registrationOffset);
          const failedProviders = credentialProviders.splice(providerOffset);
          for (const [key, provider] of codexProviders)
            if (failedProviders.includes(provider)) codexProviders.delete(key);
          await Promise.allSettled([
            ...wrappers.map((file) => rm(file, { force: true })),
            ...failedRegistrations.map((registration) => registration.release()),
            ...failedCleanups.map((cleanup) => Promise.resolve().then(cleanup)),
            ...failedProviders.map((provider) => provider.close())
          ]);
          const diagnostic: ConnectorActivationDiagnostic = {
            packageId: selection.packageId,
            version: selection.version,
            code: 'CONNECTOR_ACTIVATION_FAILED'
          };
          diagnostics.push(diagnostic);
          nodeLog('runner.mar-agent.connector.activation_failed', {
            packageId: selection.packageId,
            version: selection.version,
            code: diagnostic.code
          });
          continue;
        }
      }
      context.signal.throwIfAborted();
      const environment = accepted.environment;
      if (commandDirectory && accepted.handles.size > 0) {
        environment.PATH = appendSearchPath(context.commandEnvironment?.PATH ?? process.env.PATH, [
          commandDirectory
        ]);
      }
      return {
        extensions: combineExecutionExtensions(
          ...allExtensions,
          connectorCatalogExtension(entries, context.scene === 'HOSTED')
        ),
        environment,
        ...(commandDirectory === undefined ? {} : { commandPath: commandDirectory }),
        diagnostics,
        dispose
      };
    } catch (error) {
      await dispose();
      throw error;
    }
  }
}

function resolveActiveConnectors(
  prepared: readonly PreparedConnector[],
  references: readonly ConnectorVersionReference[],
  scene: ConnectorScene
): ActiveConnector[] {
  if (references.length !== prepared.length) throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
  const refs = new Map(
    references.map((reference) => [
      `${reference.package.id}\0${reference.package.version}`,
      reference
    ])
  );
  if (refs.size !== references.length) throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
  return prepared.map((selection) => {
    if (!selection.scenes.includes(scene)) throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
    const reference = refs.get(`${selection.packageId}\0${selection.version}`);
    if (
      reference === undefined ||
      !reference.manifest.scenes.includes(scene) ||
      reference.package.configVersion !== selection.configVersion
    )
      throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
    return { prepared: selection, manifest: reference.manifest, reference };
  });
}

function validateManifest(
  manifest: ConnectorManifest,
  selection: PreparedConnector,
  reference: ConnectorVersionReference
): void {
  // The upload namespace is assigned by Server. Never import user code into the host.
  if (
    manifest.id.startsWith('custom-') &&
    (manifest.entry ||
      manifest.tools?.length ||
      manifest.scenes.includes('PLAN') ||
      (manifest.scenes.includes('HOSTED') && (!!manifest.configSchema || !!manifest.credentials)) ||
      Object.values(manifest.credentials ?? {}).some((c) => c.type === 'CODEX_OAUTH'))
  )
    throw connectorError('CONNECTOR_MANIFEST_INVALID');
  const parsed = connectorManifestSchema.safeParse(manifest);
  if (
    !parsed.success ||
    parsed.data.id !== selection.packageId ||
    (manifest.sourceId !== undefined && manifest.sourceId !== selection.sourceId) ||
    parsed.data.version !== selection.version ||
    parsed.data.configVersion !== selection.configVersion ||
    parsed.data.runtimeApiVersion !== reference.package.runtimeApiVersion ||
    parsed.data.runtimeApiVersion !== CONNECTOR_RUNTIME_API_VERSION
  )
    throw connectorError('CONNECTOR_VERSION_UNAVAILABLE');
}

function validateConnectorConfiguration(
  manifest: ConnectorManifest,
  selection: PreparedConnector
): void {
  const config = selection.config;
  const properties = activeConfigProperties(manifest, selection);
  const required = activeConfigRequired(manifest, selection);
  if (Object.keys(config).some((key) => !properties.has(key)))
    throw connectorError('CONNECTOR_CONFIG_INVALID');
  for (const key of required) {
    if (Object.hasOwn(config, key)) continue;
    const credentialName = Object.entries(manifest.credentials ?? {}).find(
      ([, credential]) => credential.field === key
    )?.[0];
    if (
      credentialName === undefined ||
      selection.credentialBindings?.[credentialName] === undefined
    )
      throw connectorError('CONNECTOR_CONFIG_INVALID');
  }
  for (const [key, value] of Object.entries(config)) {
    const field = properties.get(key);
    if (field === undefined || field.writeOnly) throw connectorError('CONNECTOR_CONFIG_INVALID');
    if (field.type === 'boolean' ? typeof value !== 'boolean' : typeof value !== 'string')
      throw connectorError('CONNECTOR_CONFIG_INVALID');
    if (typeof value === 'string') {
      if (
        (field.enum !== undefined && !field.enum.includes(value)) ||
        (field.const !== undefined && field.const !== value) ||
        (field.minLength !== undefined && value.length < field.minLength) ||
        (field.maxLength !== undefined && value.length > field.maxLength)
      )
        throw connectorError('CONNECTOR_CONFIG_INVALID');
      validateFieldFormat(field.format, value);
    }
  }
  for (const [name, credential] of Object.entries(manifest.credentials ?? {})) {
    const field = properties.get(credential.field);
    if (field === undefined) {
      if (selection.credentialBindings?.[name] !== undefined)
        throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
      continue;
    }
    if (credential.type === 'CODEX_OAUTH') {
      if (field.writeOnly || !Object.hasOwn(config, credential.field))
        throw connectorError('CONNECTOR_CONFIG_INVALID');
    } else if (!field.writeOnly || Object.hasOwn(config, credential.field)) {
      throw connectorError('CONNECTOR_CONFIG_INVALID');
    }
    const binding = selection.credentialBindings?.[name];
    if (binding !== undefined && properties.get(credential.field) === undefined)
      throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    if (required.includes(credential.field) && binding === undefined)
      throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
    if (binding !== undefined && binding.type !== credential.type)
      throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
  }
  if (
    Object.keys(selection.credentialBindings ?? {}).some(
      (name) => manifest.credentials?.[name] === undefined
    )
  )
    throw connectorError('CONNECTOR_CREDENTIAL_UNAVAILABLE');
  for (const script of manifest.scripts ?? []) {
    if (
      script.credentials.some(
        (name) =>
          manifest.credentials?.[name] === undefined ||
          manifest.credentials[name]!.type === 'CODEX_OAUTH'
      )
    )
      throw connectorError('CONNECTOR_MANIFEST_INVALID');
  }
}

function activeConfigProperties(manifest: ConnectorManifest, selection: PreparedConnector) {
  const config = selection.config;
  const schema = manifest.configSchema;
  if (!schema) return new Map<string, import('@myagentroam/protocol').ConnectorField>();
  const branches = schema.oneOf;
  if (branches?.length) {
    const matches = branches.filter(
      (branch) =>
        Object.entries(branch.properties).every(
          ([key, field]) => field.const === undefined || config[key] === field.const
        ) &&
        branch.required.every(
          (key) =>
            Object.hasOwn(config, key) ||
            Object.entries(manifest.credentials ?? {}).some(
              ([name, credential]) =>
                credential.field === key && selection.credentialBindings?.[name] !== undefined
            )
        )
    );
    if (matches.length !== 1) throw connectorError('CONNECTOR_CONFIG_INVALID');
    return new Map(Object.entries(matches[0]!.properties));
  }
  return new Map(Object.entries(schema.properties ?? {}));
}

function activeConfigRequired(manifest: ConnectorManifest, selection: PreparedConnector): string[] {
  const config = selection.config;
  const schema = manifest.configSchema;
  if (!schema) return [];
  const branch = schema.oneOf?.length
    ? schema.oneOf.find((candidate) =>
        Object.entries(candidate.properties).every(
          ([key, field]) => field.const === undefined || config[key] === field.const
        )
      )
    : undefined;
  return [...(schema.required ?? []), ...(branch?.required ?? [])];
}

function validateFieldFormat(format: string | undefined, value: string): void {
  if (format === undefined || format === 'codex-credential') return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw connectorError('CONNECTOR_CONFIG_INVALID');
  }
  if (
    format === 'socks5-url'
      ? url.protocol !== 'socks5:' || url.hostname.length === 0
      : url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))
  )
    throw connectorError('CONNECTOR_CONFIG_INVALID');
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function resolvePackageFile(directory: string, relativePath: string): string {
  if (
    relativePath.length === 0 ||
    relativePath.includes('\\') ||
    relativePath.includes('\0') ||
    path.isAbsolute(relativePath) ||
    relativePath.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    throw connectorError('CONNECTOR_MANIFEST_INVALID');
  const resolved = path.resolve(directory, ...relativePath.split('/'));
  if (!resolved.startsWith(`${path.resolve(directory)}${path.sep}`))
    throw connectorError('CONNECTOR_MANIFEST_INVALID');
  return resolved;
}

function validateExtensionTools(
  extensions: LocalAgentExecutionExtensions,
  manifest: ConnectorManifest,
  names: Set<string>,
  commands: Set<string>
): void {
  const declared = new Set(
    (manifest.tools ?? []).map((tool) => (typeof tool === 'string' ? tool : tool.name))
  );
  const actual = extensions.tools ?? [];
  if (
    new Set(actual.map((tool) => tool.name)).size !== actual.length ||
    actual.some(
      (tool) =>
        !declared.has(tool.name) ||
        names.has(tool.name) ||
        commands.has(normalizeCommandName(tool.name))
    ) ||
    ((extensions.executeTool !== undefined || extensions.isToolAvailable !== undefined) &&
      actual.length === 0) ||
    extensions.skillCatalogs?.length ||
    extensions.deferredTools?.length ||
    (extensions.skills?.length ?? 0) > 0
  )
    throw connectorError('CONNECTOR_ACTIVATION_INVALID');
  for (const tool of actual) {
    names.add(tool.name);
    commands.add(normalizeCommandName(tool.name));
  }
}

// Uploaded commands share PATH with the execution. Never let a wrapper intercept a host command.
async function shadowsCommand(name: string, searchPath: string) {
  const windows = process.platform === 'win32';
  const suffixes = windows
    ? ['', ...(process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';')]
    : [''];
  for (const dir of searchPath.split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      try {
        await access(path.join(dir, name + suffix), windows ? constants.F_OK : constants.X_OK);
        return true;
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? ''))
          throw error;
      }
    }
  }
  return false;
}

function normalizeCommandName(name: string): string {
  return process.platform === 'win32' ? name.toLocaleLowerCase('en-US') : name;
}

export function connectorHandleEnvironmentName(scriptName: string): string {
  return `NODE_CONNECTOR_${scriptName.replaceAll('-', '_').toUpperCase()}_HANDLE`;
}

async function writeCommandWrappers(
  directory: string,
  commands: readonly { readonly name: string; readonly file: string }[],
  wrappers: string[]
): Promise<void> {
  await chmod(directory, 0o700);
  for (const command of commands) {
    const interpreter = await commandInterpreter(command.file);
    if (process.platform === 'win32') {
      const commandFile = path.join(directory, `${command.name}.cmd`);
      await writeFile(
        commandFile,
        `@echo off\r\n${interpreter.map(quoteCmdArgument).join(' ')} "${command.file}" %*\r\n`,
        {
          encoding: 'utf8',
          mode: 0o700,
          flag: 'wx'
        }
      );
      wrappers.push(commandFile);
    } else {
      const file = path.join(directory, command.name);
      await writeFile(
        file,
        `#!/bin/sh\nexec ${[...interpreter, command.file].map(quoteShellArgument).join(' ')} "$@"\n`,
        {
          encoding: 'utf8',
          mode: 0o700,
          flag: 'wx'
        }
      );
      wrappers.push(file);
      await chmod(file, 0o700);
    }
  }
}

async function commandInterpreter(script: string): Promise<string[]> {
  const extension = path.extname(script).toLowerCase();
  const firstLine = (await readFile(script, 'utf8')).split(/\r?\n/u, 1)[0] ?? '';
  if (firstLine.startsWith('#!')) {
    const words = firstLine.slice(2).trim().split(/\s+/u).filter(Boolean);
    if (words.length === 0) throw connectorError('CONNECTOR_SCRIPT_UNSUPPORTED');
    return words;
  }
  if (extension === '.mjs' || extension === '.js' || extension === '.cjs') return ['node'];
  if (extension === '.py') return ['python3'];
  if (extension === '.sh') return ['sh'];
  throw connectorError('CONNECTOR_SCRIPT_UNSUPPORTED');
}

function quoteShellArgument(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function quoteCmdArgument(value: string): string {
  if (/[\s&|<>^]/u.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

function connectorError(code: string): AgentError {
  return new AgentError(code, 'The connector execution is unavailable.');
}
