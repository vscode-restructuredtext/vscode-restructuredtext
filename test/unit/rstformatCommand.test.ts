import * as assert from 'assert';

import {getRstformatCommand} from '../../src/util/rstformatCommand';

describe('getRstformatCommand', () => {
    it('runs rstformat as a module in the selected Python interpreter', () => {
        assert.deepStrictEqual(
            getRstformatCommand('/project/.venv/bin/python', ['--flag']),
            {
                command: '/project/.venv/bin/python',
                args: ['-m', 'rstformat', '--flag'],
            }
        );
    });
});
