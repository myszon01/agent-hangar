import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { capText, formatUsd } from '../../src/protocol/spend.ts';

describe('spend figures', () => {
  it('below a dollar, a tenth of a cent where it matters, so small turns do not round into nonsense', () => {
    assert.equal(formatUsd(0), '$0.00');
    assert.equal(formatUsd(400), '<$0.001');
    assert.equal(formatUsd(12_500), '$0.013');
    assert.equal(formatUsd(25_000), '$0.025');
    assert.equal(formatUsd(20_000), '$0.02');
    assert.equal(formatUsd(999_400), '$0.999');
    // Claude Code's estimate uses the same figure: a whole cent with 2 decimals, otherwise 3 below $1.
    assert.equal(formatUsd(421_000), '$0.421');
    assert.equal(formatUsd(420_000), '$0.42');
    assert.equal(formatUsd(999_600), '$1.00');
    assert.equal(formatUsd(1_254_000), '$1.25');
    assert.equal(formatUsd(2_500_000_000), '$2500.00');
  });

  it('after a resume the cap says what it counts and the total', () => {
    // Turns of $0.0125 on a $0.02 cap: stopped at $0.025, resumed, $0.05 in total.
    assert.equal(capText({ microUsd: 20_000, usedMicroUsd: 25_000, reached: false, totalMicroUsd: 50_000 }), 'Spend cap $0.02: $0.025 used since Restart fresh ($0.05 in total)');
    assert.equal(capText({ microUsd: 2_500_000, usedMicroUsd: 1_250_000, reached: false, totalMicroUsd: null }), 'Spend cap $2.50: $1.25 used');
  });
});
