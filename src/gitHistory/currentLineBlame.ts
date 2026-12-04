import * as vscode from 'vscode';
import { blameDate } from './blameDate';
import { type BlameLine, repositoryPath } from './historyGit';
import {
  currentGitApi,
  historyGit,
  type HistoryGitApi,
  type HistoryRepository,
  repositoryForFile,
} from './repository';

export const REVEAL_COMMIT = 'youcommit.revealCommit';
const MAX_BLAME_LINES = 12_000;
const MAX_BLAME_BYTES = 1024 * 1024;
const hoverTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'long' });

interface BlameSnapshot {
  key: string;
  request: AbortController;
  timer?: NodeJS.Timeout;
  lines?: Map<number, BlameLine>;
  failed?: boolean;
}

interface Annotation {
  document: vscode.TextDocument;
  version: number;
  line: number;
  info: BlameLine;
  repo: HistoryRepository;
  api: HistoryGitApi;
}

export class CurrentLineBlame implements vscode.Disposable {
  private readonly decoration = vscode.window.createTextEditorDecorationType({
    after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em' },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly subscriptions: vscode.Disposable[] = [this.decoration];
  private apiSubscriptions: vscode.Disposable[] = [];
  private api?: HistoryGitApi;
  private repoId?: string;
  private repoSubscription?: vscode.Disposable;
  private editor?: vscode.TextEditor;
  private annotation?: Annotation;
  private snapshot?: BlameSnapshot;
  private disposed = false;

  constructor() {
    this.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
        if (textEditor === vscode.window.activeTextEditor) this.update();
      }),
      vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
        if (contentChanges.length && document === vscode.window.activeTextEditor?.document)
          this.update();
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('youcommit.blame') ||
          event.affectsConfiguration('git.blame.editorDecoration.enabled') ||
          event.affectsConfiguration('git.enabled')
        )
          this.update();
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.initializeGit()),
      vscode.extensions.onDidChange(() => this.initializeGit()),
      vscode.languages.registerHoverProvider(
        { scheme: 'file' },
        {
          provideHover: (document, position, token) => this.provideHover(document, position, token),
        },
      ),
    );
    this.initializeGit();
  }

  private initializeGit(): void {
    if (!vscode.workspace.isTrusted) return;
    const extension = vscode.extensions.getExtension('vscode.git');
    if (extension?.isActive) {
      this.update();
    } else if (extension) {
      void extension.activate().then(
        () => this.update(),
        () => this.update(),
      );
    }
  }

  private update(): void {
    if (this.disposed) return;
    const editor = vscode.window.activeTextEditor;
    if (this.editor !== editor) {
      this.clearAnnotation();
      this.editor = editor;
    }
    const api = vscode.workspace.isTrusted ? currentGitApi() : undefined;
    if (api !== this.api) {
      this.watchRepo();
      this.apiSubscriptions.forEach((sub) => sub.dispose());
      this.apiSubscriptions = api
        ? [
            api.onDidOpenRepository(() => this.update()),
            api.onDidCloseRepository(() => this.update()),
          ]
        : [];
      this.api = api;
      this.resetSnapshot();
    }
    const document = editor?.document;
    const configuration =
      document && vscode.workspace.getConfiguration('youcommit.blame', document.uri);
    const repo = api && document && repositoryForFile(api, document.uri);
    this.watchRepo(repo);
    if (
      !editor ||
      !document ||
      !configuration?.get('enabled', true) ||
      !api ||
      !repo ||
      !repo.state.HEAD?.commit ||
      document.lineCount > MAX_BLAME_LINES ||
      vscode.workspace.getConfiguration('git').get('blame.editorDecoration.enabled', false)
    ) {
      this.resetSnapshot();
      return;
    }
    const path = repositoryPath(repo.rootUri.fsPath, document.uri.fsPath);
    if (!path) {
      this.resetSnapshot();
      return;
    }

    const key = JSON.stringify([
      this.repoId,
      repo.state.HEAD.commit,
      document.uri.toString(),
      document.version,
    ]);
    if (this.snapshot?.key !== key) {
      this.resetSnapshot();
      const text = document.getText();
      const snapshot: BlameSnapshot = (this.snapshot = { key, request: new AbortController() });
      if (Buffer.byteLength(text) > MAX_BLAME_BYTES || text.includes('\0')) return;
      snapshot.timer = setTimeout(() => {
        snapshot.timer = undefined;
        void historyGit(api, repo)
          .blame(path, text, snapshot.request.signal)
          .then(
            (lines) => {
              if (this.snapshot !== snapshot || snapshot.request.signal.aborted) return;
              snapshot.lines = lines;
              this.update();
            },
            () => {
              snapshot.failed = true;
            },
          );
      }, 225);
    }
    const line = editor.selection.active.line;
    const info = this.snapshot.lines?.get(line);
    if (!info) {
      this.clearAnnotation();
      return;
    }
    const mode = configuration.get<'date' | 'relative'>('dateFormat', 'date');
    const contentText = info.hash
      ? [info.author, info.date && blameDate(info.date, mode)].filter(Boolean).join(' · ')
      : '未提交';
    this.annotation = { document, version: document.version, line, info, repo, api };
    editor.setDecorations(this.decoration, [
      { range: endOfLine(line), renderOptions: { after: { contentText } } },
    ]);
  }

  private watchRepo(repo?: HistoryRepository): void {
    const id = repo?.rootUri.toString();
    if (this.repoId === id) return;
    this.repoSubscription?.dispose();
    this.repoId = id;
    this.repoSubscription = repo?.state.onDidChange(() => {
      // Retry an unavailable result on repo status changes, e.g. after staging a new file.
      if (this.snapshot?.failed) this.resetSnapshot();
      this.update();
    });
  }

  private async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
  ): Promise<vscode.Hover | undefined> {
    const annotation = this.annotation;
    if (
      !annotation ||
      annotation.document !== document ||
      annotation.version !== document.version ||
      annotation.line !== position.line ||
      position.character !== document.lineAt(position.line).range.end.character ||
      token.isCancellationRequested
    )
      return;
    const { info, repo, api } = annotation;
    const content = new vscode.MarkdownString();
    if (!info.hash)
      return new vscode.Hover(content.appendText('此行尚未提交。'), endOfLine(position.line));
    const request = new AbortController();
    const cancel = token.onCancellationRequested(() => request.abort());
    try {
      const details = await historyGit(api, repo).details(info.hash, request.signal);
      if (
        token.isCancellationRequested ||
        document.version !== annotation.version ||
        this.annotation?.document !== document ||
        this.annotation.line !== position.line
      )
        return;
      content.appendText(`${details.author} · ${hoverTime.format(new Date(details.date))}`);
      content.appendMarkdown('\n\n');
      content.appendCodeblock(details.hash);
      content.appendText(details.message);
      const target = vscode.Uri.from({
        scheme: 'command',
        path: REVEAL_COMMIT,
        // The command opener decodes the query after URI parsing. Preserve escapes in the nested repo URI.
        query: encodeURIComponent(JSON.stringify([repo.rootUri.toString(), details.hash])),
      });
      content.appendMarkdown(`\n\n[在 Git Graph 中查看](${target.toString()})`);
      content.isTrusted = { enabledCommands: [REVEAL_COMMIT] };
      return new vscode.Hover(content, endOfLine(position.line));
    } catch {
      return;
    } finally {
      cancel.dispose();
    }
  }

  private clearAnnotation(): void {
    if (this.annotation) this.editor?.setDecorations(this.decoration, []);
    this.annotation = undefined;
  }

  private resetSnapshot(): void {
    if (this.snapshot?.timer) clearTimeout(this.snapshot.timer);
    this.snapshot?.request.abort();
    this.snapshot = undefined;
    this.clearAnnotation();
  }

  dispose(): void {
    this.disposed = true;
    this.resetSnapshot();
    this.repoSubscription?.dispose();
    this.apiSubscriptions.forEach((sub) => sub.dispose());
    this.subscriptions.forEach((sub) => sub.dispose());
  }
}

function endOfLine(line: number): vscode.Range {
  const position = new vscode.Position(line, Number.MAX_SAFE_INTEGER);
  return new vscode.Range(position, position);
}
