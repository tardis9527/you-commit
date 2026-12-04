import { execFileSync } from 'node:child_process';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { blameDate } from '../src/gitHistory/blameDate';
import { GraphLayout } from '../src/gitHistory/graphLayout';
import { HistoryGit, repositoryPath } from '../src/gitHistory/historyGit';

const directories: string[] = [];
function fixture() {
  const path = mkdtempSync(join(tmpdir(), 'youcommit-history-'));
  directories.push(path);
  return path;
}

afterAll(() => {
  for (const path of directories) rmSync(path, { recursive: true, force: true });
});

const runGit = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    },
  }).trim();

describe('Git history in real repositories', () => {
  const root = fixture();
  const file = '归属 [a].ts';
  const renamed = '新的 #文件.ts';
  const git = new HistoryGit('git', root);
  let initial: string;
  let feature: string;
  let main: string;
  let merge: string;
  let tip: string;

  beforeAll(() => {
    runGit(root, 'init', '-b', 'main');
    runGit(root, 'config', 'user.name', '张三');
    runGit(root, 'config', 'user.email', 'fixture@example.invalid');
    runGit(root, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(root, file), 'first\ndelete me\nlast\n');
    runGit(root, 'add', '--all');
    runGit(root, 'commit', '-m', '初始提交', '-m', 'Commit body with < and >');
    initial = runGit(root, 'rev-parse', 'HEAD');
    runGit(root, 'switch', '-c', 'feat/test');
    writeFileSync(join(root, 'feature.ts'), 'feature branch\n');
    runGit(root, 'add', '--all');
    runGit(root, 'commit', '-m', 'feature commit');
    feature = runGit(root, 'rev-parse', 'HEAD');
    runGit(root, 'switch', 'main');
    writeFileSync(join(root, 'main.ts'), 'main branch\n');
    runGit(root, 'add', '--all');
    runGit(root, 'commit', '-m', 'main commit');
    main = runGit(root, 'rev-parse', 'HEAD');
    runGit(root, 'merge', '--no-ff', 'feat/test', '-m', 'merge feature');
    merge = runGit(root, 'rev-parse', 'HEAD');
    runGit(root, 'update-ref', 'refs/remotes/origin/dev', feature);
    runGit(root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
    runGit(root, 'tag', '-a', 'v1', '-m', 'release', initial);
    renameSync(join(root, 'main.ts'), join(root, renamed));
    runGit(root, 'add', '--all');
    runGit(root, 'commit', '-m', 'rename file');
    tip = runGit(root, 'rev-parse', 'HEAD');
  });

  it('keeps topological merge parents, handles remote/tag refs and joins paginated lanes', async () => {
    const refs = await git.refs();
    expect(refs).toEqual(
      expect.arrayContaining([
        { kind: 'local', name: 'main', hash: tip },
        { kind: 'remote', name: 'origin/dev', hash: feature },
        { kind: 'tag', name: 'v1', hash: initial },
      ]),
    );
    expect(refs.some((ref) => ref.name === 'origin/HEAD')).toBe(false);
    const roots = refs.map((ref) => ref.hash);
    const full = await git.log(roots, 0, 50);
    const first = await git.log(roots, 0, 2);
    const second = await git.log(roots, 2, 50);
    expect([...first, ...second]).toEqual(full);
    expect(full.map((commit) => commit.hash)).toHaveLength(5);
    expect(full[1]).toMatchObject({ hash: merge, parents: [main, feature] });
    expect(full.at(-1)).toMatchObject({
      hash: initial,
      subject: '初始提交',
      author: '张三',
      parents: [],
    });
    const layout = new GraphLayout();
    const firstRows = layout.append(first);
    expect(
      firstRows[1].edges.filter((edge) => edge.start === 'middle').map((edge) => edge.to),
    ).toEqual([0, 1]);
    const secondRows = layout.append(second);
    expect([...firstRows, ...secondRows]).toEqual(new GraphLayout().append(full));
    expect(secondRows.at(-1)?.edges.every((edge) => edge.end === 'middle')).toBe(true);
  });

  it('reads full commit messages and computes root, merge and rename diffs', async () => {
    const details = await git.details(initial);
    expect(details).toMatchObject({
      message: '初始提交\n\nCommit body with < and >',
      author: '张三',
    });
    expect(await git.files(initial, details.parent)).toEqual([{ status: 'A', path: file }]);
    expect(await git.files(merge, (await git.details(merge)).parent)).toEqual([
      { status: 'A', path: 'feature.ts' },
    ]);
    expect(await git.files(tip, merge)).toEqual([
      { status: 'R100', oldPath: 'main.ts', path: renamed },
    ]);
    expect(await git.file(tip, renamed)).toBe('main branch\n');
  });

  it('keeps blame attribution aligned after unsaved insertions, deletions and replacements', async () => {
    const lines = await git.blame(file, 'inserted\nfirst\nlast\nchanged final line\n');
    expect(lines.get(0)).toEqual({});
    expect(lines.get(1)).toMatchObject({ hash: initial, author: '张三', date: expect.any(String) });
    expect(lines.get(2)?.hash).toBe(initial);
    expect(lines.get(3)).toEqual({});
    expect(lines.has(4)).toBe(false);
    const changed = await git.blame(file, 'first\nreplacement\nlast\n');
    expect(changed.get(1)).toEqual({});
    await expect(git.blame('untracked.ts', 'not tracked\n')).rejects.toThrow();
  });

  it('keeps shallow boundaries terminal, and handles empty repos', async () => {
    const shallow = fixture();
    runGit(shallow, 'clone', '--depth=1', '--no-local', root, '.');
    const shallowGit = new HistoryGit('git', shallow);
    const commits = await shallowGit.log([tip], 0, 10);
    expect(commits).toHaveLength(1);
    expect(commits[0].parents).toEqual([]);
    expect(await shallowGit.file(tip, renamed)).toBe('main branch\n');
    const empty = fixture();
    runGit(empty, 'init');
    const emptyGit = new HistoryGit('git', empty);
    expect(await emptyGit.refs()).toEqual([]);
    expect(await emptyGit.log([], 0, 20)).toEqual([]);
  });
});

it('formats current-line dates using the chosen display mode', () => {
  const date = '2026-12-04T12:00:00.000Z';
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const local = new Date(date);
  expect(blameDate(date, 'date', now)).toBe(`2026-12-${String(local.getDate()).padStart(2, '0')}`);
  expect(blameDate(date, 'relative', now)).toBe('3天前');
  expect(blameDate(date, 'relative', Date.parse(date) + 10_000)).toBe('刚刚');
});

it('rejects paths outside the selected repository and normalizes paths for Git', () => {
  const root = join(tmpdir(), 'one');
  expect(repositoryPath(root, join(root, 'sub', 'a [1]'))).toBe('sub/a [1]');
  expect(repositoryPath(root, join(tmpdir(), 'oneMore', 'a'))).toBeUndefined();
  expect(repositoryPath(root, root)).toBeUndefined();
});
