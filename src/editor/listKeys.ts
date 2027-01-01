/**
 * Decides when list editing has to handle Enter or Backspace itself.
 *
 * A keybinding that runs a command reaches the editor through the extension
 * host, so text typed right after the key can arrive first. Input methods such
 * as UniKey send Backspace and the replacement characters in one go, and the
 * late delete then removes the wrong character (issue #428). The keys must
 * therefore stay native everywhere else.
 */
export function needsListBackspace(
    textBeforeCursor: string,
    hasSelection: boolean
): boolean {
    return (
        hasSelection ||
        /^\s*([-+*]|[0-9]+[.)]) +(\[[ x]\] )?$/.test(textBeforeCursor)
    );
}

/** A list item or a block quote, where Enter continues or ends the block. */
export function needsListEnter(textBeforeCursor: string): boolean {
    return (
        /^\s*([-+*]|[0-9]+[.)])( |$)/.test(textBeforeCursor) ||
        textBeforeCursor.startsWith('> ')
    );
}
