const crypto = require('crypto');

const API_REPORT = 'packages/core/etc/sentry-react-native.api.md';

module.exports = async function ({ markdown, danger }) {
  const changedFiles = [...danger.git.modified_files, ...danger.git.created_files, ...danger.git.deleted_files];
  if (!changedFiles.includes(API_REPORT)) {
    return;
  }

  // GitHub anchors each file in the PR "Files changed" view as `diff-<sha256 of the path>`.
  const anchor = `diff-${crypto.createHash('sha256').update(API_REPORT).digest('hex')}`;
  const pr = danger.github.pr;
  const url = `https://github.com/${pr.base.repo.full_name}/pull/${pr.number}/files#${anchor}`;

  markdown(`### 🔍 Public API changes\n\nThis PR changes the public API. Review the changes in [\`${API_REPORT}\`](${url}).`);
};
