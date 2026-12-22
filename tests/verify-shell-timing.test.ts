import * as fs from 'fs';
import * as path from 'path';

describe('stage scripts use portable timing', () => {
  // now_ms (portable) instead of GNU `date +%s%3N` (absent on macOS).
  const verifyPaths = [
    'src/templates/plugins/playwright/.har/stages/browser-e2e.sh',
    'src/templates/plugins/rocketsim/.har/stages/rocketsim-flows.sh',
    'src/templates/plugins/gitleaks/.har/stages/secrets-scan.sh',
    'src/templates/plugins/hadolint/.har/stages/dockerfile-lint.sh',
    'src/templates/plugins/trivy/.har/stages/vuln-scan.sh',
    'src/templates/plugins/semgrep/.har/stages/sast.sh',
    'src/templates/plugins/sonarcloud/.har/stages/code-quality.sh',
    'src/templates/plugins/wiz/.har/stages/wiz-scan.sh',
    'src/templates/plugins/snyk/.har/stages/snyk-scan.sh',
    'src/templates/plugins/gosec/.har/stages/go-sast.sh',
    'src/templates/plugins/knip/.har/stages/unused-code.sh',
    'src/templates/plugins/cloudsmith/.har/stages/package-policy.sh',
    'src/templates/plugins/zap/.har/stages/dast.sh',
    'src/templates/plugins/nuclei/.har/stages/nuclei-scan.sh',
    'src/templates/plugins/grype/.har/stages/grype-scan.sh',
    'src/templates/plugins/trufflehog/.har/stages/secrets-trufflehog.sh',
    'src/templates/plugins/actionlint/.har/stages/workflow-lint.sh',
    'src/templates/plugins/axe/.har/stages/a11y.sh',
    'src/templates/plugins/lighthouse/.har/stages/web-audit.sh',
    'src/templates/plugins/cypress/.har/stages/cypress-e2e.sh',
    'src/templates/plugins/ticket-review/.har/stages/ticket-review.sh',
    'src/templates/plugins/qodo/.har/stages/local-review.sh',
    'src/templates/plugins/coderabbit/.har/stages/code-review.sh',
    'control/.har/stages/browser-e2e.sh',
    'control/.har/stages/docker-build.sh',
    'docs/.har/stages/browser-e2e.sh',
    'docs/.har/stages/capture-screenshots.sh',
  ];

  it.each(verifyPaths)('%s uses now_ms instead of GNU date', (relPath) => {
    const verifyScript = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
    expect(verifyScript).toContain('$(now_ms)');
    expect(verifyScript).not.toContain('date +%s%3N');
  });

  it.each([
    'src/templates/plugins/rocketsim/.har/stages/rocketsim-flows.sh',
  ])('%s avoids mapfile (absent in macOS bash 3.2)', (relPath) => {
    const script = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
    expect(script).not.toMatch(/^\s*mapfile/m);
    expect(script).not.toMatch(/^\s*readarray/m);
  });
});

describe('plugin template stage scripts follow the 1.0 stage surface', () => {
  // The runner exports WORK_DIR, ENV_FILE, AGENT_ID and HAR_HARNESS_DIR with
  // harness.env and the slot env file already sourced — agent-slot.sh is
  // retired, so a fresh plugin install must not reference it (#290).
  const stagePaths = [
    'src/templates/plugins/playwright/.har/stages/browser-e2e.sh',
    'src/templates/plugins/rocketsim/.har/stages/rocketsim-flows.sh',
    'src/templates/plugins/gitleaks/.har/stages/secrets-scan.sh',
    'src/templates/plugins/hadolint/.har/stages/dockerfile-lint.sh',
    'src/templates/plugins/shellcheck/.har/stages/shell-lint.sh',
    'src/templates/plugins/trivy/.har/stages/vuln-scan.sh',
    'src/templates/plugins/osv-scanner/.har/stages/dependency-scan.sh',
    'src/templates/plugins/semgrep/.har/stages/sast.sh',
    'src/templates/plugins/sonarcloud/.har/stages/code-quality.sh',
    'src/templates/plugins/wiz/.har/stages/wiz-scan.sh',
    'src/templates/plugins/snyk/.har/stages/snyk-scan.sh',
    'src/templates/plugins/gosec/.har/stages/go-sast.sh',
    'src/templates/plugins/knip/.har/stages/unused-code.sh',
    'src/templates/plugins/cloudsmith/.har/stages/package-policy.sh',
    'src/templates/plugins/zap/.har/stages/dast.sh',
    'src/templates/plugins/zizmor/.har/stages/actions-security.sh',
    'src/templates/plugins/nuclei/.har/stages/nuclei-scan.sh',
    'src/templates/plugins/bandit/.har/stages/python-sast.sh',
    'src/templates/plugins/brakeman/.har/stages/rails-sast.sh',
    'src/templates/plugins/opengrep/.har/stages/opengrep-scan.sh',
    'src/templates/plugins/checkov/.har/stages/iac-scan.sh',
    'src/templates/plugins/grype/.har/stages/grype-scan.sh',
    'src/templates/plugins/trufflehog/.har/stages/secrets-trufflehog.sh',
    'src/templates/plugins/actionlint/.har/stages/workflow-lint.sh',
    'src/templates/plugins/axe/.har/stages/a11y.sh',
    'src/templates/plugins/lighthouse/.har/stages/web-audit.sh',
    'src/templates/plugins/cypress/.har/stages/cypress-e2e.sh',
    'src/templates/plugins/qodo/.har/stages/local-review.sh',
    'src/templates/plugins/codeql/.har/stages/code-scan.sh',
    'src/templates/plugins/custom-stage-skeleton.sh',
  ];

  it.each(stagePaths)('%s uses the runner contract, not agent-slot.sh', (relPath) => {
    const script = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8');
    expect(script).not.toMatch(/source\s+"?\$HARNESS_DIR\/agent-slot\.sh/);
    expect(script).not.toMatch(/provision-toolchain\.sh/);
    expect(script).not.toMatch(
      /\b(validate_agent_id|resolve_agent_env_file|resolve_agent_work_dir|har_suggest_launch)\b/,
    );
    expect(script).toContain(
      'HARNESS_DIR="${HAR_HARNESS_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"',
    );
    expect(script).toMatch(/ENV_FILE="\$\{ENV_FILE:\?/);
    expect(script).toMatch(/WORK_DIR="\$\{WORK_DIR:\?/);
    expect(script).toMatch(/AGENT_ID="\$\{1:-\$\{AGENT_ID:\?/);
  });
});
