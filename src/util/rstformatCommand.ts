/**
 * Resolve the command used to run rstformat.
 *
 * Running it as a module keeps the formatter in the selected Python
 * interpreter. In particular, this avoids relying on VS Code's extension
 * host PATH containing a uv project's virtual environment bin directory.
 */
export function getRstformatCommand(
    pythonPath: string,
    args: string[]
): {command: string; args: string[]} {
    return {command: pythonPath, args: ['-m', 'rstformat', ...args]};
}
