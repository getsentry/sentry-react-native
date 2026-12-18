const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ConsoleMessageId, Extractor, ExtractorConfig, ExtractorLogLevel } = require('@microsoft/api-extractor');

// Generates (default) or checks (`--check`) the API report in etc/.
//
// Wraps api-extractor so the committed report holds only the public API surface.
// api-extractor writes warnings it can't attach to a declaration (e.g. ae-forgotten-export)
// at the end of the report with their source location (`src/js/foo.ts:93:3`). Those line
// and column numbers change on any refactor of the source file, which churns the report
// without a public API change. This strips them and sorts the warning lines before the
// report is compared or written.
//
// api-extractor runs in production mode, so it never writes etc/ itself: it always writes
// the raw report to its temp folder, and this script compares the normalized report.

const ROOT = path.resolve(__dirname, '..');
const CHECK = process.argv.includes('--check');

// api-extractor compares the raw report against etc/, which no longer matches once
// locations are stripped. This script does the comparison instead.
const SUPPRESSED_MESSAGE_IDS = new Set([ConsoleMessageId.ApiReportNotCopied, ConsoleMessageId.ApiReportDiff]);

const WARNINGS_HEADER = '// Warnings were encountered during analysis:';
// `// src/js/foo.ts:93:3 - (ae-forgotten-export) ...` -> `// src/js/foo.ts - (ae-forgotten-export) ...`
const LOCATION_REGEX = /^(\/\/ \S+?):\d+(?::\d+)?( - \()/;

function toLf(content) {
  return content.replace(/\r\n/g, '\n');
}

function normalizeReport(content) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const start = lines.indexOf(WARNINGS_HEADER);
  if (start === -1) {
    return content;
  }
  // The header is followed by a `//` spacer line, then one warning per line until a blank line.
  const first = start + 2;
  let end = first;
  while (end < lines.length && lines[end] !== '') {
    end++;
  }
  const warnings = lines
    .slice(first, end)
    .map(line => line.replace(LOCATION_REGEX, '$1$2'))
    .sort();
  lines.splice(first, warnings.length, ...warnings);
  return lines.join(eol);
}

const config = ExtractorConfig.loadFileAndPrepare(path.join(ROOT, 'api-extractor.json'));
const result = Extractor.invoke(config, {
  localBuild: false,
  showVerboseMessages: true,
  messageCallback: message => {
    if (SUPPRESSED_MESSAGE_IDS.has(message.messageId)) {
      message.logLevel = ExtractorLogLevel.None;
      message.handled = true;
    }
  },
});

// Match `api-extractor run --local` (fails on errors) and `api-extractor run` (fails on errors and warnings).
if (result.errorCount > 0 || (CHECK && result.warningCount > 0)) {
  console.error(`API Extractor completed with ${result.errorCount} error(s) and ${result.warningCount} warning(s)`);
  process.exit(1);
}

let failed = false;
for (const { fileName } of config.reportConfigs) {
  const actualPath = path.join(config.reportTempFolder, fileName);
  const expectedPath = path.join(config.reportFolder, fileName);
  const actual = normalizeReport(fs.readFileSync(actualPath, 'utf8'));
  // Keep the temp copy normalized so it can be diffed against or copied to etc/.
  fs.writeFileSync(actualPath, actual);

  const expected = fs.existsSync(expectedPath) ? fs.readFileSync(expectedPath, 'utf8') : undefined;
  if (expected !== undefined && toLf(expected) === toLf(actual)) {
    console.log(`The API report is up to date: ${path.relative(ROOT, expectedPath)}`);
    continue;
  }

  if (CHECK) {
    failed = true;
    console.error(
      `The API report is out of date: ${path.relative(ROOT, expectedPath)}. Run \`yarn api-report\` and commit the result.`,
    );
    if (expected !== undefined) {
      spawnSync('git', ['--no-pager', 'diff', '--no-index', '--', expectedPath, actualPath], { stdio: 'inherit' });
    }
  } else {
    fs.writeFileSync(expectedPath, actual);
    console.log(`Updated the API report: ${path.relative(ROOT, expectedPath)}`);
  }
}

if (failed) {
  process.exit(1);
}
