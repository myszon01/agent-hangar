import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LaunchRefusedError } from '../../src/agents/adapter.ts';
import { tomlStringArray } from '../../src/agents/toml.ts';

describe('tomlStringArray (Codex -c notify, section 6.4)', () => {
  it('writes JSON string escapes, which TOML basic strings share: a Windows path stays a path', () => {
    assert.equal(tomlStringArray(['C:\\Users\\n\\node.exe', 'say "hi"', 'é ✓ 😀']), '["C:\\\\Users\\\\n\\\\node.exe","say \\"hi\\"","é ✓ 😀"]');
    assert.equal(tomlStringArray([]), '[]');
  });

  it('refuses control characters, DEL and lone surrogates instead of writing invalid TOML', () => {
    for (const bad of ['a\nb', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\ud800b', 'a\udc00b', '\ud800']) {
      assert.throws(() => tomlStringArray(['ok', bad]), LaunchRefusedError, JSON.stringify(bad));
    }
    assert.equal(tomlStringArray(['😀']), '["😀"]', 'a surrogate pair is fine');
  });
});
