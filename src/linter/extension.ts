import * as vscode from 'vscode';
import * as path from 'path';
import container from '../inversify.config';
import {NAMES, TYPES} from '../types';
import {Configuration} from '../util/configuration';
import {Logger} from '../util/logger';
import {Python} from '../util/python';
import {releasePolicies} from './releases';
import RstLintingProvider from './rstLinter';
import {WebLinterName, WebLintingProvider} from './webLintingProvider';

const shownUpgradePrompts = new Set<string>();
const promptedUnsupportedReleases: string[] = [];
const promptedUpgradeCommands = new Map<string, string>();
const displayedUpgradePrompts: string[] = [];
const upgradePromptResponses: string[] = [];
let upgradePromptTestMode = false;
const PYTHON_ENVS_EXTENSION = 'ms-python.vscode-python-envs';

export function getPromptedUnsupportedReleases(): string[] {
    return promptedUnsupportedReleases.slice();
}

export function getPromptedUpgradeCommands(): Record<string, string> {
    return Object.fromEntries(promptedUpgradeCommands.entries());
}

export function getDisplayedUpgradePrompts(): string[] {
    return displayedUpgradePrompts.slice();
}

export function resetPromptedUnsupportedReleases(): void {
    upgradePromptTestMode = false;
    promptedUnsupportedReleases.length = 0;
    displayedUpgradePrompts.length = 0;
    upgradePromptResponses.length = 0;
    shownUpgradePrompts.clear();
    promptedUpgradeCommands.clear();
}

export function setUpgradePromptTestResponses(responses: string[]): void {
    upgradePromptTestMode = true;
    upgradePromptResponses.splice(
        0,
        upgradePromptResponses.length,
        ...responses
    );
}

export async function promptUnsupportedReleaseForTests(
    linterName: keyof typeof releasePolicies,
    detectedVersion: string,
    configuredExecutablePath?: string
): Promise<boolean> {
    const configuration = container.get<Configuration>(TYPES.Configuration);
    const logger = container.getNamed<Logger>(TYPES.Logger, NAMES.Main);
    return validateSupportedRelease(
        linterName,
        detectedVersion,
        configuration,
        logger,
        configuredExecutablePath,
        undefined
    );
}

export async function activate(
    context: vscode.ExtensionContext,
    python: Python,
    logger: Logger
) {
    const configuration = container.get<Configuration>(TYPES.Configuration);
    // Register every desktop provider. Each provider applies disabledLinters
    // against the document URI, so a global default cannot disable a tool in
    // another workspace root that enables it.
    const doc8 = setupDoc8Linter(context, configuration, logger, python);
    setupRstCheckLinter(context, configuration, logger, python);
    const rstlint = new RstLintingProvider(
        'rst-lint',
        'restructuredtext_lint.cli',
        resource => configuration.getRstLintPath(resource),
        null,
        resource => configuration.getRstLintExtraArgs(resource),
        logger,
        python,
        resource => doc8.isAvailable(resource),
        'restructuredtext-lint',
        (resource, version) =>
            validateSupportedRelease(
                'rst-lint',
                version,
                configuration,
                logger,
                configuration.getRstLintPath(resource),
                resource,
                python
            )
    );
    rstlint.activate(context.subscriptions);
    logger.info('Enabled rst-lint linting...');
}

function setupDoc8Linter(
    context: vscode.ExtensionContext,
    configuration: Configuration,
    logger: Logger,
    python: Python
): RstLintingProvider {
    const doc8 = new RstLintingProvider(
        'doc8',
        'doc8',
        resource => configuration.getDoc8Path(resource),
        null,
        resource => configuration.getDoc8ExtraArgs(resource),
        logger,
        python,
        undefined,
        'doc8',
        (resource, version) =>
            validateSupportedRelease(
                'doc8',
                version,
                configuration,
                logger,
                configuration.getDoc8Path(resource),
                resource,
                python
            )
    );
    doc8.activate(context.subscriptions);
    logger.info('Enabled doc8 linting...');
    return doc8;
}

function setupRstCheckLinter(
    context: vscode.ExtensionContext,
    configuration: Configuration,
    logger: Logger,
    python: Python
): void {
    const rstcheck = new RstLintingProvider(
        'rstcheck',
        null,
        resource => configuration.getRstCheckPath(resource),
        'rstcheck',
        resource => configuration.getRstCheckExtraArgs(resource),
        logger,
        python,
        undefined,
        'rstcheck',
        (resource, version) =>
            validateSupportedRelease(
                'rstcheck',
                version,
                configuration,
                logger,
                configuration.getRstCheckPath(resource),
                resource,
                python
            )
    );
    rstcheck.activate(context.subscriptions);
    logger.info('Enabled rstcheck linting...');
}

async function validateSupportedRelease(
    linterName: keyof typeof releasePolicies,
    detectedVersion: string,
    configuration: Configuration,
    logger: Logger,
    configuredExecutablePath?: string,
    resource?: vscode.Uri,
    python?: Python
): Promise<boolean> {
    const semver = require('semver');
    const policy = releasePolicies[linterName];
    const normalized = detectedVersion.trim();
    const coerced = semver.coerce(normalized);
    const major = coerced ? semver.major(coerced.version) : undefined;
    if (major !== undefined && policy.supportedMajorVersions.includes(major)) {
        return true;
    }

    const supportedMajors = policy.supportedMajorVersions
        .map(value => `${value}.x`)
        .join(' and ');
    const message =
        `Detected unsupported ${policy.name} version ${normalized || 'unknown'}. ` +
        `This extension supports ${supportedMajors} and skips older releases.`;
    logger.warning(message);
    await promptToUpgrade(
        policy,
        normalized,
        configuration,
        configuredExecutablePath,
        resource,
        python
    );
    return false;
}

async function promptToUpgrade(
    policy: (typeof releasePolicies)[keyof typeof releasePolicies],
    detectedVersion: string,
    configuration: Configuration,
    configuredExecutablePath?: string,
    resource?: vscode.Uri,
    python?: Python
): Promise<void> {
    const rootPath = resource && configuration.getRootPath(resource);
    const promptKey = rootPath
        ? `${policy.name}:${detectedVersion}:${rootPath}`
        : `${policy.name}:${detectedVersion}`;
    if (shownUpgradePrompts.has(promptKey)) {
        return;
    }
    shownUpgradePrompts.add(promptKey);
    promptedUnsupportedReleases.push(promptKey);

    const suggestedCommand = await getUpgradeCommand(
        policy,
        configuration,
        configuredExecutablePath,
        resource
    );
    promptedUpgradeCommands.set(promptKey, suggestedCommand);
    if (configuration.getLinterInstallRecommendationDisabled(resource)) {
        return;
    }
    if (process.env.RST_LINTER_TEST_SUPPRESS_PROMPTS === '1') {
        return;
    }

    const openLabel = 'Open Release Info';
    const runLabel = 'Run Suggested Command';
    const installLabel = 'Copy Suggested Command';
    const neverAskLabel = 'Never Ask Again';
    const promptMessage =
        `reStructuredText detected unsupported ${policy.name} ${detectedVersion}. ` +
        `Upgrade to a supported release line (${policy.supportedMajorVersions
            .map(value => `${value}.x`)
            .join(' or ')}). Latest stable: ${policy.latestStableVersion}. ` +
        `Suggested command: ${suggestedCommand}`;
    displayedUpgradePrompts.push(promptKey);
    const selection =
        upgradePromptTestMode && upgradePromptResponses.length > 0
            ? upgradePromptResponses.shift()
            : await vscode.window.showWarningMessage(
                  promptMessage,
                  openLabel,
                  runLabel,
                  installLabel,
                  neverAskLabel
              );

    if (selection === openLabel) {
        if (!upgradePromptTestMode) {
            await vscode.env.openExternal(vscode.Uri.parse(policy.upgradeUrl));
        }
    } else if (selection === runLabel) {
        if (!upgradePromptTestMode) {
            const terminal =
                vscode.window.activeTerminal ??
                vscode.window.createTerminal('reStructuredText');
            terminal.show(true);
            terminal.sendText(suggestedCommand, true);
            python?.clearProbeCache();
        }
    } else if (selection === installLabel) {
        if (!upgradePromptTestMode) {
            await vscode.env.clipboard.writeText(suggestedCommand);
            await vscode.window.showInformationMessage(
                `Copied upgrade command for ${policy.name} to the clipboard.`
            );
        }
    } else if (selection === neverAskLabel) {
        await configuration.setLinterInstallRecommendationDisabled(resource);
    }
}

async function getUpgradeCommand(
    policy: (typeof releasePolicies)[keyof typeof releasePolicies],
    configuration: Configuration,
    configuredExecutablePath?: string,
    resource?: vscode.Uri
): Promise<string> {
    const envInfo = await getPythonEnvironmentInfo(
        resource,
        configuration,
        configuredExecutablePath
    );
    const packageName = policy.packageName;

    if (envInfo.managerId?.endsWith(':poetry')) {
        return `poetry add --group dev ${packageName}`;
    }

    if (envInfo.managerId?.endsWith(':pipenv')) {
        return `pipenv install --dev ${packageName}`;
    }

    if (envInfo.managerId?.endsWith(':conda')) {
        if (envInfo.sysPrefix) {
            return `conda run -p "${envInfo.sysPrefix}" python -m pip install -U ${packageName}`;
        }
        return `conda run python -m pip install -U ${packageName}`;
    }

    if (envInfo.pythonPath && (await isUvEnvironment(envInfo.pythonPath))) {
        return `uv pip install --python "${envInfo.pythonPath}" -U ${packageName}`;
    }

    if (envInfo.pythonPath) {
        return `"${envInfo.pythonPath}" -m pip install -U ${packageName}`;
    }

    return `python -m pip install -U ${packageName}`;
}

async function getPythonEnvironmentInfo(
    resource: vscode.Uri | undefined,
    configuration: Configuration,
    configuredExecutablePath?: string
): Promise<{managerId?: string; pythonPath?: string; sysPrefix?: string}> {
    try {
        const extension = vscode.extensions.getExtension(PYTHON_ENVS_EXTENSION);
        if (extension) {
            if (!extension.isActive) {
                await extension.activate();
            }

            const api = extension.exports as {
                getEnvironment?: (scope: vscode.Uri | undefined) => Promise<
                    | {
                          envId?: {managerId?: string};
                          execInfo?: {run?: {executable?: string}};
                          sysPrefix?: string;
                      }
                    | undefined
                >;
            };
            if (api?.getEnvironment) {
                const environment = await api.getEnvironment(resource);
                if (environment) {
                    return {
                        managerId: environment.envId?.managerId,
                        pythonPath: environment.execInfo?.run?.executable,
                        sysPrefix: environment.sysPrefix,
                    };
                }
            }
        }
    } catch (error) {
        loggerDebugEnvironmentInfo(error);
    }

    const inferredPython = inferPythonPathFromExecutable(
        configuredExecutablePath
    );
    if (inferredPython) {
        return {
            pythonPath: inferredPython,
            sysPrefix: path.dirname(path.dirname(inferredPython)),
        };
    }

    const pythonPath = await configuration.getPythonPath(resource);
    return {
        pythonPath,
    };
}

function loggerDebugEnvironmentInfo(_error: unknown): void {
    // Best-effort only; falling back to the selected interpreter path is sufficient.
}

async function isUvEnvironment(pythonPath: string): Promise<boolean> {
    if (vscode.env.uiKind !== vscode.UIKind.Desktop) {
        return false;
    }

    const cfgPath = path.join(
        path.dirname(path.dirname(pythonPath)),
        'pyvenv.cfg'
    );
    try {
        const fs = await import('fs');
        const contents = fs.readFileSync(cfgPath, 'utf8');
        return /^\s*uv\s*=/m.test(contents);
    } catch (error) {
        return false;
    }
}

function inferPythonPathFromExecutable(
    executablePath: string | undefined
): string | undefined {
    if (!executablePath) {
        return undefined;
    }

    const dir = path.dirname(executablePath);
    const candidate = path.join(
        dir,
        process.platform === 'win32' ? 'python.exe' : 'python'
    );
    return candidate;
}

export function activateWeb(
    context: vscode.ExtensionContext,
    logger: Logger
): void {
    const configuration = container.get<Configuration>(TYPES.Configuration);
    const disabled = configuration.getLinterDisabled() ?? [];
    const doc8Enabled = !disabled.includes('doc8');
    const tools: Array<
        [WebLinterName, (resource: vscode.Uri) => string[] | undefined]
    > = [
        ['doc8', resource => configuration.getDoc8ExtraArgs(resource)],
        ['rstcheck', resource => configuration.getRstCheckExtraArgs(resource)],
        ['rst-lint', resource => configuration.getRstLintExtraArgs(resource)],
    ];

    for (const [tool, getExtraArgs] of tools) {
        if (disabled.includes(tool) || (tool === 'rst-lint' && doc8Enabled)) {
            continue;
        }
        const provider = new WebLintingProvider(tool, getExtraArgs, logger);
        provider.activate(context.subscriptions);
    }
}
