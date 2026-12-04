import * as vscode from 'vscode';
import { HistoryGit, repositoryPath } from './historyGit';

export interface HistoryRepository {
  rootUri: vscode.Uri;
  state: {
    HEAD?: { commit?: string; name?: string };
    indexChanges: Array<{ uri: vscode.Uri }>;
    workingTreeChanges: Array<{ uri: vscode.Uri }>;
    mergeChanges: Array<{ uri: vscode.Uri }>;
    untrackedChanges?: Array<{ uri: vscode.Uri }>;
    onDidChange: vscode.Event<void>;
  };
}

export interface HistoryGitApi {
  git: { path: string };
  repositories: HistoryRepository[];
  onDidOpenRepository: vscode.Event<HistoryRepository>;
  onDidCloseRepository: vscode.Event<HistoryRepository>;
}

interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): HistoryGitApi;
}

let cached: { extension: GitExtension; api: HistoryGitApi } | undefined;

export function currentGitApi(): HistoryGitApi | undefined {
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension?.isActive || !extension.exports.enabled) {
    cached = undefined;
    return;
  }
  if (cached?.extension !== extension.exports) {
    cached = { extension: extension.exports, api: extension.exports.getAPI(1) };
  }
  return cached.api;
}

export function repositoryForFile(
  api: HistoryGitApi,
  uri: vscode.Uri,
): HistoryRepository | undefined {
  if (uri.scheme !== 'file') return;
  return api.repositories
    .filter(
      (repo) => repo.rootUri.scheme === 'file' && repositoryPath(repo.rootUri.fsPath, uri.fsPath),
    )
    .sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length)[0];
}

export function historyGit(api: HistoryGitApi, repo: HistoryRepository): HistoryGit {
  return new HistoryGit(api.git.path, repo.rootUri.fsPath);
}
