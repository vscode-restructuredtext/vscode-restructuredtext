'use strict';

import * as cp from 'child_process';
import * as path from 'path';

import * as vscode from 'vscode';

import {Logger} from '../util/logger';
import {Python} from '../util/python';
import {ThrottledDelayer} from '../util/async';
import {LineDecoder} from '../util/lineDecoder';

enum RunTrigger {
    onSave,
    onType,
    off,
}

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace RunTrigger {
    export const strings = {
        off: 'off',
        onSave: 'onSave',
        onType: 'onType',
    };
    export const from = (value: string): RunTrigger => {
        if (value === 'onType') {
            return RunTrigger.onType;
        } else if (value === 'onSave') {
            return RunTrigger.onSave;
        } else {
            return RunTrigger.off;
        }
    };
}

export interface ILinterConfiguration {
    executable: string;
    module: string[];
    fileArgs: string[];
    bufferArgs: string[];
    extraArgs: string[];
    runTrigger: string;
    rootPath: string;
}

export interface ILinter {
    languageId: string;
    name: string;
    loadConfiguration: (resource: vscode.Uri) => Promise<ILinterConfiguration>;
    isAvailable?: (resource: vscode.Uri) => Promise<boolean>;
    process: (output: string[]) => vscode.Diagnostic[];
}

export class LintingProvider {
    public linterConfiguration: ILinterConfiguration;

    private readonly executablesNotFound = new Set<string>();
    private diagnosticCollection: vscode.DiagnosticCollection;
    private delayers: {[key: string]: ThrottledDelayer<void>};

    constructor(
        private readonly linter: ILinter,
        private readonly logger: Logger,
        private readonly python: Python
    ) {
        this.delayers = Object.create(null);
    }

    public activate(subscriptions: vscode.Disposable[]) {
        this.diagnosticCollection =
            vscode.languages.createDiagnosticCollection();
        subscriptions.push(this);
        vscode.workspace.onDidChangeConfiguration(
            this.resetConfiguration,
            this,
            subscriptions
        );
        vscode.workspace.onDidSaveTextDocument(
            textDocument => {
                if (textDocument.fileName.endsWith('settings.json')) {
                    this.resetConfiguration();
                }
            },
            null,
            subscriptions
        );
        this.resetConfiguration();

        vscode.workspace.onDidOpenTextDocument(
            this.triggerLint,
            this,
            subscriptions
        );
        vscode.workspace.onDidChangeTextDocument(
            event => this.triggerLint(event.document, true),
            null,
            subscriptions
        );
        vscode.workspace.onDidSaveTextDocument(
            this.triggerLint,
            this,
            subscriptions
        );
        vscode.workspace.onDidCloseTextDocument(
            textDocument => {
                this.diagnosticCollection.delete(textDocument.uri);
                delete this.delayers[textDocument.uri.toString()];
            },
            null,
            subscriptions
        );
    }

    public dispose(): void {
        this.diagnosticCollection.clear();
        this.diagnosticCollection.dispose();
    }

    private resetConfiguration(): void {
        this.linterConfiguration = null;
        this.executablesNotFound.clear();
        this.python.clearProbeCache();
        this.delayers = Object.create(null);
        vscode.workspace.textDocuments.forEach(textDocument => {
            void this.triggerLint(textDocument);
        });
    }

    private async triggerLint(
        textDocument: vscode.TextDocument,
        isChange = false
    ): Promise<void> {
        if (
            textDocument.languageId !== this.linter.languageId ||
            textDocument.uri.scheme !== 'file'
        ) {
            return;
        }
        // Keep this configuration local to the document. Sharing one mutable
        // value causes a delayed lint in one workspace root to inherit another
        // root's executable or run setting.
        const linterConfiguration = await this.linter.loadConfiguration(
            textDocument.uri
        );
        this.linterConfiguration = linterConfiguration;

        if (
            this.executablesNotFound.has(linterConfiguration.executable) ||
            RunTrigger.from(linterConfiguration.runTrigger) ===
                RunTrigger.off ||
            (isChange &&
                RunTrigger.from(linterConfiguration.runTrigger) !==
                    RunTrigger.onType)
        ) {
            this.diagnosticCollection.delete(textDocument.uri);
            return;
        }

        if (
            this.linter.isAvailable &&
            !(await this.linter.isAvailable(textDocument.uri))
        ) {
            this.diagnosticCollection.delete(textDocument.uri);
            return;
        }

        const key = textDocument.uri.toString();
        let delayer = this.delayers[key];
        if (!delayer) {
            delayer = new ThrottledDelayer<void>(
                RunTrigger.from(linterConfiguration.runTrigger) ===
                    RunTrigger.onType
                    ? 250
                    : 0
            );
            this.delayers[key] = delayer;
        }
        void delayer.trigger(() =>
            this.doLint(textDocument, linterConfiguration)
        );
    }

    private async doLint(
        textDocument: vscode.TextDocument,
        linterConfiguration: ILinterConfiguration
    ): Promise<void> {
        // Resolve the interpreter from the document URI. Do not rely on the
        // mutable interpreter selected while the extension was activated: a
        // multi-root workspace may use a different environment per document.
        if (!(await this.python.getExecutablePath(textDocument.uri))) {
            this.diagnosticCollection.delete(textDocument.uri);
            return;
        }

        return new Promise<void>(resolve => {
            const executable = linterConfiguration.executable;
            const decoder = new LineDecoder();
            let diagnostics: vscode.Diagnostic[] = [];
            const file = '"' + textDocument.fileName + '"';
            // Run from the document's directory so tools such as doc8 pick
            // up configuration files next to it (issue #461).
            const cwd = path.dirname(textDocument.fileName);
            const options: cp.SpawnOptions | undefined = cwd
                ? {cwd, shell: true}
                : undefined;
            let args: string[] = [];
            args = args.concat(linterConfiguration.module);
            if (
                RunTrigger.from(linterConfiguration.runTrigger) ===
                RunTrigger.onSave
            ) {
                args = args.concat(linterConfiguration.fileArgs.slice(0));
                args.push(file);
            } else {
                args.push(file);
            }
            args = args.concat(linterConfiguration.extraArgs);

            const childProcess = safeSpawn(executable, args, options);
            this.logger.debug(
                `[linter] Execute: ${executable} ${args.join(' ')} (cwd=${
                    (options && options.cwd) || 'default'
                }).`
            );
            childProcess.on('error', (error: Error) => {
                if (this.executablesNotFound.has(executable)) {
                    resolve();
                    return;
                }
                let message: string = null;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                if ((error as any).code === 'ENOENT') {
                    message = `Cannot lint ${textDocument.fileName}. The executable '${executable}' was not found. Use the '${this.linter.languageId}.linter.executablePath' setting to configure the location of the executable`;
                } else {
                    message = error.message
                        ? error.message
                        : `Failed to run executable using path: ${executable}. Reason is unknown.`;
                }
                this.logger.debug(`[linter] ${message}`);
                vscode.window.showInformationMessage(message);
                this.executablesNotFound.add(executable);
                this.diagnosticCollection.delete(textDocument.uri);
                resolve();
            });

            const onDataEvent = (data: Buffer) => {
                decoder.write(data);
            };
            const onEndEvent = () => {
                decoder.end();
                const lines = decoder.getLines();
                if (lines && lines.length > 0) {
                    diagnostics = this.linter.process(lines);
                }
                this.diagnosticCollection.set(textDocument.uri, diagnostics);
                resolve();
            };

            if (childProcess.pid) {
                if (
                    RunTrigger.from(linterConfiguration.runTrigger) ===
                    RunTrigger.onType
                ) {
                    childProcess.stdin.write(textDocument.getText());
                    childProcess.stdin.end();
                }
                childProcess.stderr.on('data', onDataEvent);
                childProcess.stderr.on('end', onEndEvent);
                childProcess.stdout.on('data', onDataEvent);
                childProcess.stdout.on('end', onEndEvent);
            } else {
                resolve();
            }
        });
    }
}

// Add safe spawn helper function
function safeSpawn(
    command: string,
    args: string[],
    options: cp.SpawnOptions
): cp.ChildProcess {
    if (typeof cp.spawn === 'function') {
        return cp.spawn(command, args, options);
    } else {
        // Fallback implementation or error handling
        console.error('spawn is not available in this environment');
        // Return a minimal compatible object with expected interface
        const mockProcess = {
            stdout: {
                on: () => {},
            },
            stderr: {
                on: () => {},
            },
            on: function (event: string, callback: (error: Error) => void) {
                if (event === 'error') {
                    callback(new Error('spawn not supported'));
                }
                return this;
            },
        };
        return mockProcess as unknown as cp.ChildProcess;
    }
}
