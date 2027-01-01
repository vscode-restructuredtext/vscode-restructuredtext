import * as assert from 'assert';
import {needsListBackspace, needsListEnter} from '../../src/editor/listKeys';

describe('list editing keys', () => {
    it('leaves Backspace to the editor in ordinary text', () => {
        for (const text of ['', 'Vie', '- Vie', '1. item', '> Vie', '-', '    ']) {
            assert.strictEqual(needsListBackspace(text, false), false, text);
        }
    });

    it('handles Backspace after a list marker or with a selection', () => {
        for (const text of ['- ', '  * ', '1. ', '2) ', '- [ ] ', '  1. [x] ']) {
            assert.strictEqual(needsListBackspace(text, false), true, text);
        }
        assert.strictEqual(needsListBackspace('Vie', true), true);
    });

    it('leaves Enter to the editor in ordinary text', () => {
        for (const text of ['', 'Vie', '-word', '**bold**', '1.5 m', '>x']) {
            assert.strictEqual(needsListEnter(text), false, text);
        }
    });

    it('handles Enter in lists and block quotes', () => {
        for (const text of ['-', '- ', '- item', '  2. item', '- [x] task', '> quote']) {
            assert.strictEqual(needsListEnter(text), true, text);
        }
    });
});
