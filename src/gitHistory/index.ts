import * as vscode from 'vscode';
import { CurrentLineBlame, REVEAL_COMMIT } from './currentLineBlame';
import { GraphPanel, registerHistoryFileProvider } from './graphPanel';
import { isHash } from './historyGit';
import { currentGitApi } from './repository';

export function registerGitHistory(context: vscode.ExtensionContext): void {
  const graph = new GraphPanel(context);
  context.subscriptions.push(
    graph,
    new CurrentLineBlame(),
    registerHistoryFileProvider(),
    vscode.commands.registerCommand(
      'youcommit.openGitGraph',
      (sourceControl?: vscode.SourceControl) => graph.open(sourceControl),
    ),
    vscode.commands.registerCommand(REVEAL_COMMIT, (repoId: unknown, hash: unknown) => {
      if (typeof repoId !== 'string' || !isHash(hash)) return;
      const repo = currentGitApi()?.repositories.find((item) => item.rootUri.toString() === repoId);
      if (repo) return graph.open(undefined, { repo, hash });
    }),
  );
}
