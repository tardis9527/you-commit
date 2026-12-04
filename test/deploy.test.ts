import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const git = spawnSync('where.exe', ['git'], { encoding: 'utf8' }).stdout?.trim().split(/\r?\n/)[0];
const bash =
  process.env.DEPLOY_TEST_BASH ??
  (process.platform === 'win32' && git ? resolve(git, '../../bin/bash.exe') : 'bash');
const tempDirs: string[] = [];
afterEach(() => {
  for (const root of tempDirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'youcommit-deploy-'));
  tempDirs.push(root);
  mkdirSync(join(root, 'scripts'));
  const bin = join(root, 'test-bin');
  mkdirSync(bin);
  copyFileSync(resolve('scripts/deploy.sh'), join(root, 'scripts', 'deploy.sh'));
  copyFileSync(
    resolve('docker-compose.production.yml'),
    join(root, 'docker-compose.production.yml'),
  );
  // A fixture marker only. The shell script must never print or copy these values.
  writeFileSync(join(root, '.env.production'), 'DATABASE_URL=secret-probe\n');
  const stubs = {
    git: `
case "$1 $2" in
  'symbolic-ref -q') printf 'main\\n' ;;
  'rev-parse --symbolic-full-name') printf 'refs/remotes/origin/main\\n' ;;
  'config --get') printf 'origin\\n' ;;
  'rev-parse --short=12') printf 'abcdefabcdef\\n' ;;
esac
`,
    flock: `[[ "\${FAIL_STAGE:-}" != lock ]]`,
    docker: `
if [[ "$1" == info ]]; then exit 0; fi
shift
snapshot=0
while [[ "$1" == -* ]]; do
  if [[ "$1" == -f && "$2" == */releases/*/compose.json ]]; then snapshot=1; fi
  shift 2
done
case "$1 \${2:-}" in
  'config --help') echo --no-env-resolution ;;
  'up --help') echo --wait-timeout ;;
  'config --no-env-resolution') printf '{"services":{"api":{"image":"fixture"}}}\\n' ;;
  'build api') echo build >> trace; [[ "\${FAIL_STAGE:-}" != build ]] ;;
  'run --rm')
    case "\${!#}" in --plan) action=plan;; --check) action=check;; *) action=apply;; esac
    echo "$action" >> trace
    [[ "$action" != "\${FAIL_STAGE:-}" ]] || exit 1
    if [[ "$action" == apply && -f database-applied ]]; then echo '没有待执行迁移。'; fi
    if [[ "$action" == apply ]]; then touch database-applied; fi
    ;;
  'up -d')
    if ((snapshot)); then echo recover >> trace; touch recovery; else echo up >> trace; [[ "\${FAIL_STAGE:-}" != up ]]; fi
    ;;
  'port api') echo '0.0.0.0:19728' ;;
esac
`,
    curl: `
if [[ "\${!#}" == */api/quota ]]; then
  echo quota >> trace
  if [[ "\${FAIL_STAGE:-}" == quota && ! -e recovery ]]; then printf '200'; else printf '400'; fi
else
  echo health >> trace
  if [[ "\${FAIL_STAGE:-}" == health && ! -e recovery ]]; then printf '503'; else printf '200'; fi
fi
`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body.trim()}\n`, { mode: 0o755 });
  }
  return {
    root,
    run(failure = '', envFile = '') {
      const child = spawnSync(
        bash,
        ['-c', 'export PATH="./test-bin:/usr/bin:$PATH"; bash scripts/deploy.sh'],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            FAIL_STAGE: failure,
            YOUCOMMIT_PROJECT_NAME: 'fixture',
            YOUCOMMIT_ENV_FILE: envFile,
          },
        },
      );
      if (child.error) throw child.error;
      return { status: child.status, output: `${child.stdout}${child.stderr}` };
    },
    trace() {
      const path = join(root, 'trace');
      return existsSync(path) ? readFileSync(path, 'utf8').trim().split(/\r?\n/) : [];
    },
    active() {
      const path = join(root, '.deploy/active.version');
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    },
  };
}

describe('production deployment', () => {
  it('orders build, migration, checks and cutover, and supports repeat deploys', () => {
    const app = fixture();
    const first = app.run();
    expect(first.status, first.output).toBe(0);
    expect(app.trace()).toEqual(['build', 'plan', 'apply', 'check', 'up', 'health', 'quota']);
    const previous = app.active();
    expect(previous).toBeDefined();
    const next = app.run();
    expect(next.status, next.output).toBe(0);
    expect(next.output).toContain('没有待执行迁移');
    expect(app.active()).not.toBe(previous);
    expect(readFileSync(join(app.root, '.deploy/previous.version'), 'utf8')).toBe(previous);
    expect(readFileSync(join(app.root, '.deploy/active.compose.json'), 'utf8')).not.toContain(
      'secret-probe',
    );
  });

  it.each(['build', 'plan', 'apply', 'check'])(
    'leaves the active container untouched if %s fails',
    (stage) => {
      const app = fixture();
      expect(app.run(stage).status).toBe(1);
      expect(app.trace()).not.toContain('up');
      expect(app.active()).toBeUndefined();
    },
  );

  it.each(['up', 'health', 'quota'])(
    'restores the previous container if %s fails during cutover',
    (stage) => {
      const app = fixture();
      expect(app.run().status).toBe(0);
      const previous = app.active();
      const result = app.run(stage);
      expect(result.status).toBe(1);
      expect(result.output).toContain('上一版 API 已恢复');
      expect(app.trace().slice(-3)).toEqual(['recover', 'health', 'quota']);
      expect(app.active()).toBe(previous);
    },
  );

  it('reports a first cutover failure and never marks it as successful', () => {
    const app = fixture();
    expect(app.run('health').output).toContain('没有已验证的上一版');
    expect(app.active()).toBeUndefined();
  });

  it('rejects concurrent deploys and retains older configuration when changing the database', () => {
    const app = fixture();
    expect(app.run('lock').status).toBe(1);
    expect(app.trace()).toEqual([]);
    expect(app.run().status).toBe(0);
    writeFileSync(join(app.root, '.env.production'), 'DATABASE_URL=changed\n');
    expect(app.run().output).toContain('上一版生产配置已改变');
    writeFileSync(join(app.root, '.env.production'), 'DATABASE_URL=secret-probe\n');
    writeFileSync(join(app.root, '.env.production.next'), 'DATABASE_URL=separate-config\n');
    expect(app.run('', '.env.production.next').status).toBe(0);
  });
});
