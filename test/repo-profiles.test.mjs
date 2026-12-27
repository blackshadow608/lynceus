import test from 'node:test';
import assert from 'node:assert/strict';
import { repoProfiles } from '../public/repo-profiles.js';

test('Rules lists resolved values beside their source, escapes commands and retains open rows', () => {
  const html = repoProfiles({ repos: [{
    repo: 'web', source: '/project/file', files: { repo: '/project/file', local: '/profiles/web.toml' },
    local: '/profiles/web.toml', values: [
      { key: 'checks.run', value: [], origin: 'repo' },
      { key: 'worktree.setup', value: ['echo <script>'], origin: 'local' },
      { key: 'deliver.merge', value: 'me', origin: 'default' },
    ],
  }] }, { opened: new Set(['profile-web']), head: String, esc: (s) => String(s).replaceAll('<', '&lt;') });
  assert.match(html, /data-k="profile-web" open/);
  assert.match(html, /checks.run[\s\S]*No checks[\s\S]*origin-repo">Repository/);
  assert.match(html, /echo &lt;script>[\s\S]*origin-local">Local Lynceus/);
  assert.match(html, /deliver.merge[\s\S]*origin-default">Default/);
  assert.doesNotMatch(html, /<script>/);
});
