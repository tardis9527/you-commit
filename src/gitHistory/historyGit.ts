import { spawn } from 'node:child_process';
import { isAbsolute, relative, sep } from 'node:path';

export const isHash = (value: unknown): value is string =>
  typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

export function repositoryPath(root: string, file: string): string | undefined {
  const path = relative(root, file);
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) return;
  return path.split(sep).join('/');
}

export interface GitRef {
  name: string;
  hash: string;
  kind: 'local' | 'remote' | 'tag';
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
}

export interface ChangedFile {
  status: string;
  path: string;
  oldPath?: string;
}

export interface BlameLine {
  hash?: string;
  author?: string;
  date?: string;
}

interface GitOptions {
  input?: string;
  signal?: AbortSignal;
  limit?: number;
}

export class HistoryGit {
  constructor(
    private readonly executable: string,
    private readonly root: string,
  ) {}

  private run(
    args: string[],
    { input, signal, limit = 16 * 1024 * 1024 }: GitOptions = {},
  ): Promise<string> {
    if (signal?.aborted) return Promise.reject(new Error('Git 请求已取消。'));
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, ['--no-pager', '--literal-pathspecs', ...args], {
        cwd: this.root,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
        },
        windowsHide: true,
        signal,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const output: Buffer[] = [];
      let bytes = 0;
      let overflow = false;
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > limit) {
          overflow = true;
          child.kill();
        } else {
          output.push(chunk);
        }
      });
      child.stderr.resume();
      child.stdin.on('error', () => {
        /* A failed Git command may close stdin early. */
      });
      child.stdin.end(input);
      child.on('error', reject);
      child.on('close', (code) => {
        if (overflow) reject(new Error('Git 输出超过大小限制。'));
        else if (code !== 0)
          reject(new Error(`无法读取 Git 数据（${args[0]}，退出码 ${code ?? '未知'}）。`));
        else resolve(Buffer.concat(output).toString('utf8'));
      });
    });
  }

  async refs(signal?: AbortSignal): Promise<GitRef[]> {
    const output = await this.run(
      [
        'for-each-ref',
        '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)',
        'refs/heads',
        'refs/remotes',
        'refs/tags',
      ],
      { signal },
    );
    const groups = [
      ['refs/heads/', 'local'],
      ['refs/remotes/', 'remote'],
      ['refs/tags/', 'tag'],
    ] as const;
    const refs = await Promise.all(
      output
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map(async (line): Promise<GitRef | undefined> => {
          const [ref, object, type, peeled, peeledType, symbolic] = line.split('\0');
          const group = groups.find(([prefix]) => ref.startsWith(prefix));
          if (!group || symbolic) return;
          let hash = type === 'commit' ? object : peeledType === 'commit' ? peeled : undefined;
          if (!hash && peeledType === 'tag') {
            hash = await this.run(['rev-parse', '--verify', `${object}^{commit}`], { signal }).then(
              (value) => value.trim(),
              () => undefined,
            );
          }
          if (isHash(hash)) return { name: ref.slice(group[0].length), hash, kind: group[1] };
        }),
    );
    return refs.filter((ref): ref is GitRef => ref !== undefined);
  }

  async log(
    roots: string[],
    offset: number,
    count: number,
    signal?: AbortSignal,
  ): Promise<Commit[]> {
    if (!roots.length) return [];
    if (!roots.every(isHash)) throw new Error('无效的 Git 提交。');
    const output = await this.run(
      [
        'log',
        '--stdin',
        '--topo-order',
        '--no-show-signature',
        '-z',
        '--format=%H%x00%P%x00%an%x00%aI%x00%s',
        `--skip=${offset}`,
        `--max-count=${count}`,
        '--',
      ],
      { input: `${roots.join('\n')}\n`, signal },
    );
    const fields = output.split('\0');
    const commits: Commit[] = [];
    for (let i = 0; i + 4 < fields.length; i += 5) {
      const [hash, parents, author, date, subject] = fields.slice(i, i + 5);
      if (!isHash(hash)) throw new Error('无法解析 Git 提交记录。');
      commits.push({ hash, parents: parents.split(' ').filter(isHash), author, date, subject });
    }
    return commits;
  }

  async details(hash: string, signal?: AbortSignal) {
    if (!isHash(hash)) throw new Error('无效的 Git 提交。');
    const result = await this.run(
      ['show', '-s', '--no-show-signature', '--format=%P%x00%an%x00%aI%x00%B', hash, '--'],
      { signal },
    );
    const [parents, author, date, ...message] = result.split('\0');
    return {
      hash,
      parent: parents.split(' ').find(isHash),
      author,
      date,
      message: message.join('\0').trimEnd(),
    };
  }

  async files(
    hash: string,
    parent: string | undefined,
    signal?: AbortSignal,
  ): Promise<ChangedFile[]> {
    if (!isHash(hash) || (parent !== undefined && !isHash(parent)))
      throw new Error('无效的 Git 提交。');
    const output = await this.run(
      [
        'diff-tree',
        '--root',
        '-r',
        '-M',
        '--no-ext-diff',
        '--no-textconv',
        '--no-commit-id',
        '--name-status',
        '-z',
        ...(parent ? [parent, hash] : [hash]),
        '--',
      ],
      { signal },
    );
    const fields = output.split('\0');
    const files: ChangedFile[] = [];
    for (let i = 0; i < fields.length - 1; ) {
      const status = fields[i++];
      const firstPath = fields[i++];
      if (/^[RC]/.test(status)) files.push({ status, oldPath: firstPath, path: fields[i++] });
      else files.push({ status, path: firstPath });
    }
    return files;
  }

  async file(hash: string, path: string, signal?: AbortSignal): Promise<string> {
    if (!isHash(hash) || !path || path.includes('\0')) throw new Error('无效的 Git 文件。');
    const text = await this.run(['cat-file', 'blob', `${hash}:${path}`], {
      signal,
      limit: 4 * 1024 * 1024,
    });
    if (text.includes('\0')) throw new Error('暂不支持在文本 Diff 中打开二进制文件。');
    return text;
  }

  async blame(path: string, text: string, signal?: AbortSignal): Promise<Map<number, BlameLine>> {
    const output = await this.run(
      ['blame', '--no-textconv', '--line-porcelain', '--contents', '-', '--', path],
      { input: text, signal },
    );
    return parseBlame(output);
  }
}

export function parseBlame(output: string): Map<number, BlameLine> {
  const lines = new Map<number, BlameLine>();
  let current: { line: number; value: BlameLine } | undefined;
  for (const line of output.split('\n')) {
    if (!current) {
      const header = /^(\S+) \d+ (\d+)(?: \d+)?$/.exec(line);
      if (!header || !isHash(header[1])) continue;
      const value = /^0+$/.test(header[1]) ? {} : { hash: header[1] };
      current = { line: Number(header[2]) - 1, value };
    } else if (line.startsWith('\t')) {
      lines.set(current.line, current.value);
      current = undefined;
    } else if (current.value.hash && line.startsWith('author ')) {
      current.value.author = line.slice('author '.length);
    } else if (current.value.hash && /^author-time -?\d+$/.test(line)) {
      const date = new Date(Number(line.slice('author-time '.length)) * 1000);
      if (Number.isFinite(date.getTime())) current.value.date = date.toISOString();
    }
  }
  return lines;
}
