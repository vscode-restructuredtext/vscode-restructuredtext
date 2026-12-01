'use strict';
import * as path from 'path';
import {Diagnostic, DiagnosticSeverity, Disposable, Range, Uri} from 'vscode';
import {Logger} from '../util/logger';
import {Python} from '../util/python';
import {Configuration} from '../util/configuration';
import {
    ILinter,
    ILinterConfiguration,
    LintingProvider,
} from './lintingProvider';
import container from '../inversify.config';
import {TYPES} from '../types';

export default class RstLintingProvider implements ILinter {
    public languageId = 'restructuredtext';

    public constructor(
        public name: string,
        private module: string | null,
        private readonly getConfiguredPath: (
            resource: Uri
        ) => string | undefined,
        private executableName: string | null,
        private readonly getExtraArgs: (resource: Uri) => string[] | undefined,
        private readonly logger: Logger,
        private readonly python: Python,
        private readonly fallbackIsAvailable?: (
            resource: Uri
        ) => Promise<boolean>,
        private readonly packageName?: string,
        private readonly validateVersion?: (
            resource: Uri,
            version: string
        ) => Promise<boolean>
    ) {}

    public activate(subscriptions: Disposable[]) {
        const provider = new LintingProvider(this, this.logger, this.python);
        provider.activate(subscriptions);
    }

    public async loadConfiguration(
        resource: Uri
    ): Promise<ILinterConfiguration> {
        let module: string[] = [];
        const configuration = container.get<Configuration>(TYPES.Configuration);

        let build = this.getConfiguredPath(resource);
        // IMPORTANT: custom path takes higher priority than module name.
        if (!build && this.module !== null) {
            const python = await this.python.getExecutablePath(resource);
            if (python) {
                build = '"' + python + '"';
                module = module.concat(['-m', this.module]);
            }
        } else if (build) {
            build = '"' + build + '"';
        }

        if (!build) {
            build = await this.resolveExecutablePath(resource);
        }

        return {
            executable: build,
            module,
            fileArgs: [],
            bufferArgs: [],
            extraArgs: (this.getExtraArgs(resource) ?? []).map(value =>
                configuration.expandMacro(value, resource)
            ),
            runTrigger: configuration.getRunType(resource),
            rootPath: configuration.getRootPath(resource),
        };
    }

    public async isAvailable(resource: Uri): Promise<boolean> {
        const configuration = container.get<Configuration>(TYPES.Configuration);
        const disabled = configuration.getLinterDisabled(resource) ?? [];
        if (disabled.includes(this.name)) {
            return false;
        }
        const configuredPath = this.getConfiguredPath(resource);
        if (configuredPath) {
            if (!this.packageName || !this.validateVersion) {
                return true;
            }
            const version = await this.python.getPackageVersionForExecutable(
                configuredPath,
                this.packageName
            );
            return version ? this.validateVersion(resource, version) : false;
        }
        if (
            this.fallbackIsAvailable &&
            (await this.fallbackIsAvailable(resource))
        ) {
            return false;
        }
        const available = await this.python.isModuleAvailable(
            resource,
            this.module ?? this.name
        );
        if (!available || !this.packageName || !this.validateVersion) {
            return available;
        }
        const version = await this.python.getPackageVersion(
            resource,
            this.packageName
        );
        return version ? this.validateVersion(resource, version) : false;
    }

    public process(contents: string[]): Diagnostic[] {
        return parseLinterOutput(this.name, contents);
    }

    private async resolveExecutablePath(resource: Uri): Promise<string> {
        if (this.executableName === null) {
            return this.name;
        }

        const python = await this.python.getExecutablePath(resource);
        if (!python) {
            return this.executableName;
        }

        return '"' + path.join(path.dirname(python), this.executableName) + '"';
    }
}

export function parseLinterOutput(
    name: string,
    contents: string[]
): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    for (const text of contents) {
        if (text.includes('No module named') || text.includes('Errno')) {
            diagnostics.push({
                range: new Range(0, 0, 0, Number.MAX_VALUE),
                severity: DiagnosticSeverity.Warning,
                message: text,
                code: null,
                source: name,
            });
            continue;
        }

        const regex =
            /(([A-Z]+)\s+)?(.+?):([0-9]+):?\s(([A-Z0-9]+)\s)?(\(([A-Z]+)\/[0-9]+\)\s)?(.+)/;
        const matches = regex.exec(text);
        if (matches === null) {
            continue;
        }

        const severity1 = matches[2];
        const file = matches[3];
        const line = matches[4];
        const code = matches[6];
        const severity2 = matches[8];
        const message = matches[9];
        if (file.endsWith('.py') && name === 'doc8') {
            continue;
        }

        const lineNumber = parseInt(line, 10) - 1;
        diagnostics.push({
            range: new Range(lineNumber, 0, lineNumber, Number.MAX_VALUE),
            severity: DiagnosticSeverity.Warning,
            message,
            code: severity1 ?? severity2 ?? code,
            source: name,
        });
    }
    return diagnostics;
}
