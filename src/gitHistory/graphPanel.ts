import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import * as vscode from 'vscode';
import { GraphLayout, type GraphRow } from './graphLayout';
import { type ChangedFile, type GitRef, isHash } from './historyGit';
import { currentGitApi, historyGit, type HistoryRepository, repositoryForFile } from './repository';

const PAGE_SIZE = 100;
const FILE_SCHEME = 'youcommit-history';
const ALL_BRANCHES = '';

const repoKey = (repo: HistoryRepository) => repo.rootUri.toString();
const refKey = (ref: GitRef) => `${ref.kind}:${ref.name}`;

interface GraphSession {
  repo: HistoryRepository;
  refs: GitRef[];
  roots: string[];
  head?: string;
  layout: GraphLayout;
  rows: GraphRow[];
  hasMore: boolean;
  loadingMore: boolean;
  changedCount: number;
}

export class GraphPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private session?: GraphSession;
  private viewRequest?: AbortController;
  private detailsRequest?: AbortController;
  private details?: { hash: string; parent?: string; files: ChangedFile[] };
  private repoId?: string;
  private branch = ALL_BRANCHES;
  private showRemote = true;
  private focusHash?: string;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async open(
    sourceControl?: vscode.SourceControl,
    target?: { repo: HistoryRepository; hash: string },
  ): Promise<void> {
    const api = currentGitApi();
    if (!vscode.workspace.isTrusted || !api?.repositories.length) {
      void vscode.window.showInformationMessage(
        'YouCommit Git Graph 需要已启用 Git 的受信任工作区。',
      );
      return;
    }
    const uri = vscode.window.activeTextEditor?.document.uri;
    const fromScm = api.repositories.find(
      (repo) => repoKey(repo) === sourceControl?.rootUri?.toString(),
    );
    const repo = target?.repo ?? fromScm ?? (uri && repositoryForFile(api, uri));
    if (repo && this.repoId !== repoKey(repo)) {
      this.repoId = repoKey(repo);
      this.branch = ALL_BRANCHES;
      this.focusHash = undefined;
    }

    if (!this.panel) {
      const resources = vscode.Uri.joinPath(this.context.extensionUri, 'resources', 'git-graph');
      this.panel = vscode.window.createWebviewPanel(
        'youcommit.gitGraph',
        'YouCommit Git Graph',
        vscode.ViewColumn.Active,
        {
          enableScripts: true,
          localResourceRoots: [resources],
          retainContextWhenHidden: true,
        },
      );
      this.panel.onDidDispose(() => {
        this.panel = undefined;
        this.cancelRequests();
        this.session = undefined;
        this.details = undefined;
      });
      this.panel.webview.onDidReceiveMessage((message: unknown) => void this.receive(message));
      this.panel.webview.html = this.html(this.panel.webview, resources);
      // The webview requests its data after registering its message handler.
      if (target) this.focusHash = target.hash;
      return;
    }

    this.panel.reveal();
    if (target) {
      if (
        this.session &&
        repoKey(this.session.repo) === repoKey(target.repo) &&
        this.session.rows.some((row) => row.commit.hash === target.hash)
      ) {
        this.post({ type: 'reveal', hash: target.hash });
        await this.selectCommit(target.hash);
        return;
      }
      this.focusHash = target.hash;
    }
    await this.refresh();
  }

  private html(webview: vscode.Webview, resources: vscode.Uri): string {
    const nonce = randomBytes(16).toString('hex');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'graph.css'));
    const script = webview.asWebviewUri(vscode.Uri.joinPath(resources, 'graph.js'));
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${css}">
<title>YouCommit Git Graph</title>
</head>
<body>
  <header class="toolbar">
    <label>仓库 <select id="repo" aria-label="仓库"></select></label>
    <label>分支 <select id="branch" aria-label="分支"></select></label>
    <label class="checkbox"><input id="remote" type="checkbox" checked> 显示远程分支</label>
    <button id="refresh" type="button" title="重新读取本地 Git 历史">刷新</button>
  </header>
  <main>
    <div id="status" role="status" hidden></div>
    <div class="history" id="history">
      <table id="graph" aria-label="Git 提交历史">
        <colgroup><col><col class="date-col"><col class="author-col"><col class="hash-col"></colgroup>
        <thead><tr><th scope="col">提交图 / 说明</th><th scope="col">时间</th><th scope="col">作者</th><th scope="col">短哈希</th></tr></thead>
        <tbody id="rows"></tbody>
      </table>
      <div class="more-bar"><button type="button" id="more" hidden>加载更多</button></div>
    </div>
    <section id="details" aria-label="提交详情" hidden></section>
  </main>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  private async receive(message: unknown): Promise<void> {
    if (!message || typeof message !== 'object' || !('type' in message)) return;
    switch (message.type) {
      case 'ready':
      case 'refresh':
        await this.refresh();
        break;
      case 'repo': {
        const api = currentGitApi();
        const id = 'id' in message ? message.id : undefined;
        if (typeof id !== 'string' || !api?.repositories.some((repo) => repoKey(repo) === id))
          return;
        this.repoId = id;
        this.branch = ALL_BRANCHES;
        this.focusHash = undefined;
        await this.refresh();
        break;
      }
      case 'branch': {
        const key = 'key' in message ? message.key : undefined;
        if (
          key !== ALL_BRANCHES &&
          !this.session?.refs.some((ref) => ref.kind !== 'tag' && refKey(ref) === key)
        )
          return;
        this.branch = key as string;
        this.focusHash = undefined;
        await this.refresh();
        break;
      }
      case 'remote':
        if (!('visible' in message) || typeof message.visible !== 'boolean') return;
        this.showRemote = message.visible;
        if (!this.showRemote && this.branch.startsWith('remote:')) this.branch = ALL_BRANCHES;
        await this.refresh();
        break;
      case 'more':
        await this.loadMore();
        break;
      case 'select':
        if ('hash' in message && isHash(message.hash)) await this.selectCommit(message.hash);
        break;
      case 'closeDetails':
        this.detailsRequest?.abort();
        this.details = undefined;
        break;
      case 'diff':
        if (
          'hash' in message &&
          'index' in message &&
          message.hash === this.details?.hash &&
          typeof message.index === 'number' &&
          Number.isInteger(message.index)
        ) {
          await this.openDiff(message.index);
        }
        break;
    }
  }

  private async refresh(): Promise<void> {
    this.cancelRequests();
    const request = (this.viewRequest = new AbortController());
    this.details = undefined;
    this.session = undefined;
    const api = currentGitApi();
    const repositories = api?.repositories ?? [];
    const repo = repositories.find((item) => repoKey(item) === this.repoId) ?? repositories[0];
    this.repoId = repo && repoKey(repo);
    this.post({
      type: 'reset',
      repositories: repositories.map((item) => ({
        id: repoKey(item),
        name: repositoryLabel(item),
        path: item.rootUri.fsPath,
      })),
      repoId: this.repoId,
      showRemote: this.showRemote,
    });
    if (!api || !repo) {
      this.post({ type: 'status', text: '没有可用的 Git 仓库。' });
      return;
    }

    try {
      const git = historyGit(api, repo);
      const refs = (await git.refs(request.signal)).filter(
        (ref) => this.showRemote || ref.kind !== 'remote',
      );
      if (request.signal.aborted) return;
      const head = repo.state.HEAD?.commit;
      const branches = refs.filter((ref) => ref.kind !== 'tag');
      const branch = branches.find((ref) => refKey(ref) === this.branch);
      this.branch = branch ? refKey(branch) : ALL_BRANCHES;
      const roots = this.focusHash
        ? [this.focusHash]
        : branch
          ? [branch.hash]
          : [...new Set([...refs.map((ref) => ref.hash), ...(isHash(head) ? [head] : [])])];
      const changedCount = new Set(
        [
          ...repo.state.indexChanges,
          ...repo.state.workingTreeChanges,
          ...repo.state.mergeChanges,
          ...(repo.state.untrackedChanges ?? []),
        ].map((change) => change.uri.toString()),
      ).size;
      const session: GraphSession = (this.session = {
        repo,
        refs,
        roots,
        head,
        layout: new GraphLayout(),
        rows: [],
        hasMore: true,
        loadingMore: false,
        changedCount,
      });
      this.post({
        type: 'scope',
        branches: branches.map((ref) => ({ key: refKey(ref), name: ref.name, kind: ref.kind })),
        branch: this.branch,
        focus: this.focusHash,
        refs: session.refs,
        head,
        changedCount,
      });
      await this.loadMore();
      if (
        !request.signal.aborted &&
        this.focusHash &&
        session.rows.some((row) => row.commit.hash === this.focusHash)
      ) {
        this.post({ type: 'reveal', hash: this.focusHash });
        await this.selectCommit(this.focusHash);
      }
    } catch (error) {
      if (!request.signal.aborted) this.post({ type: 'status', text: this.errorText(error) });
    }
  }

  private async loadMore(): Promise<void> {
    const session = this.session;
    const api = currentGitApi();
    const signal = this.viewRequest?.signal;
    if (!api || !session?.hasMore || session.loadingMore || !signal || signal.aborted) return;
    session.loadingMore = true;
    this.post({ type: 'loadingMore' });
    try {
      const page = await historyGit(api, session.repo).log(
        session.roots,
        session.rows.length,
        PAGE_SIZE + 1,
        signal,
      );
      if (signal.aborted || this.session !== session) return;
      session.hasMore = page.length > PAGE_SIZE;
      const rows = session.layout.append(page.slice(0, PAGE_SIZE));
      session.rows.push(...rows);
      this.post({ type: 'rows', rows, hasMore: session.hasMore, empty: session.rows.length === 0 });
    } catch (error) {
      if (!signal.aborted)
        this.post({
          type: 'status',
          text: this.errorText(error),
          retryMore: session.rows.length > 0,
        });
    } finally {
      session.loadingMore = false;
    }
  }

  private async selectCommit(hash: string): Promise<void> {
    const api = currentGitApi();
    const session = this.session;
    if (!api || !session?.rows.some((row) => row.commit.hash === hash)) return;
    this.detailsRequest?.abort();
    const { signal } = (this.detailsRequest = new AbortController());
    this.details = undefined;
    this.post({ type: 'detailsLoading', hash });
    try {
      const git = historyGit(api, session.repo);
      const details = await git.details(hash, signal);
      const files = await git.files(hash, details.parent, signal);
      if (signal.aborted) return;
      this.details = { hash, parent: details.parent, files };
      this.post({ type: 'details', details, files });
    } catch (error) {
      if (!signal.aborted) this.post({ type: 'detailsError', hash, text: this.errorText(error) });
    }
  }

  private async openDiff(index: number): Promise<void> {
    const repo = this.session?.repo;
    const details = this.details;
    const file = details?.files[index];
    if (!repo || !details || !file || !vscode.workspace.isTrusted) return;
    const oldHash = file.status.startsWith('A') ? null : (details.parent ?? null);
    const newHash = file.status.startsWith('D') ? null : details.hash;
    const before = fileUri(repo, oldHash, file.oldPath ?? file.path);
    const after = fileUri(repo, newHash, file.path);
    try {
      // Load both sides first so unsupported blob types surface a useful error.
      await Promise.all([
        vscode.workspace.openTextDocument(before),
        vscode.workspace.openTextDocument(after),
      ]);
      await vscode.commands.executeCommand(
        'vscode.diff',
        before,
        after,
        `${file.path} (${details.hash.slice(0, 8)})`,
      );
    } catch (error) {
      void vscode.window.showWarningMessage(this.errorText(error));
    }
  }

  private errorText(error: unknown): string {
    return error instanceof Error ? error.message : '无法读取 Git 历史。';
  }

  private post(message: object): void {
    void this.panel?.webview.postMessage(message);
  }

  private cancelRequests(): void {
    this.viewRequest?.abort();
    this.detailsRequest?.abort();
  }

  dispose(): void {
    this.cancelRequests();
    this.panel?.dispose();
  }
}

function fileUri(repo: HistoryRepository, hash: string | null, path: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: FILE_SCHEME,
    path: `/${path}`,
    query: JSON.stringify([repoKey(repo), hash]),
  });
}

export function registerHistoryFileProvider(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(FILE_SCHEME, {
    async provideTextDocumentContent(uri, token) {
      const api = currentGitApi();
      const data: unknown = JSON.parse(uri.query);
      if (!vscode.workspace.isTrusted || !api || !Array.isArray(data))
        throw new Error('无法打开 Git 文件。');
      const [id, hash] = data;
      const repo = api.repositories.find((item) => repoKey(item) === id);
      if (!repo) throw new Error('找不到此文件的 Git 仓库。');
      if (hash === null) return '';
      if (!isHash(hash)) throw new Error('无效的 Git 提交。');
      const request = new AbortController();
      const cancel = token.onCancellationRequested(() => request.abort());
      if (token.isCancellationRequested) request.abort();
      try {
        return await historyGit(api, repo).file(hash, uri.path.slice(1), request.signal);
      } finally {
        cancel.dispose();
      }
    },
  });
}

function repositoryLabel(repo: HistoryRepository): string {
  const folder = vscode.workspace.getWorkspaceFolder(repo.rootUri);
  if (folder?.uri.toString() === repoKey(repo)) return folder.name;
  if (folder) return vscode.workspace.asRelativePath(repo.rootUri, true);
  return basename(repo.rootUri.fsPath) || repo.rootUri.fsPath;
}
