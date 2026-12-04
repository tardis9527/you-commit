import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionContext, SecretStorage } from 'vscode';
import { ConfigManager, SecretManager } from '../src/config';
import { activate } from '../src/extension';
import { BuiltinService } from '../src/services/builtinService';
import { handleAiError } from '../src/utils/errors';

const ui = vi.hoisted(() => {
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  return {
    commands,
    executeCommand: vi.fn(async (id: string, ...args: unknown[]) => commands.get(id)?.(...args)),
    showInputBox: vi.fn(),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    appendLine: vi.fn(),
    openExternal: vi.fn(),
  };
});

vi.mock('vscode', () => ({
  commands: {
    executeCommand: ui.executeCommand,
    registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => ui.commands.set(id, handler),
  },
  env: { machineId: 'test-machine', openExternal: ui.openExternal },
  Uri: { parse: (value: string) => value },
  StatusBarAlignment: { Right: 2 },
  window: {
    showInputBox: ui.showInputBox,
    showErrorMessage: ui.showErrorMessage,
    showWarningMessage: ui.showWarningMessage,
    showInformationMessage: ui.showInformationMessage,
    createStatusBarItem: () => ({ show: vi.fn(), hide: vi.fn() }),
    createOutputChannel: () => ({ appendLine: ui.appendLine }),
  },
  workspace: {
    onDidChangeConfiguration: vi.fn(),
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => ({
        serviceMode: 'builtin',
        builtinServiceUrl: 'https://youcommit.example.invalid',
      }[key] ?? fallback),
    }),
  },
}));

vi.mock('../src/gitHistory', () => ({ registerGitHistory: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();
const secretStorage = { get: vi.fn(), store: vi.fn() } satisfies Partial<SecretStorage>;
const fixtureKey = 'YC-fixture';
const invalidKey = () => Response.json({ message: 'Invalid service key' }, { status: 404 });

beforeEach(async () => {
  vi.clearAllMocks();
  ui.commands.clear();
  fetchMock.mockReset();
  ui.showInputBox.mockReset();
  ui.showErrorMessage.mockReset();
  ui.showWarningMessage.mockReset();
  secretStorage.get.mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetchMock);
  activate({ secrets: secretStorage, subscriptions: [] } as unknown as ExtensionContext);
  await vi.waitFor(() => expect(ui.executeCommand).toHaveBeenCalledWith(
    'workbench.action.openWalkthrough', 'tardis9527.you-commit#youcommit.setup', true,
  ));
  ui.executeCommand.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

function runCommand(id: string): unknown {
  const handler = ui.commands.get(id);
  if (!handler) throw new Error(`Command not registered: ${id}`);
  return handler();
}

describe('内置服务中文提示', () => {
  it('激活失败时显示中文，并从通知直达 YouCommit 设置', async () => {
    ui.showInputBox.mockResolvedValue(fixtureKey);
    ui.showErrorMessage.mockResolvedValue('打开设置');
    fetchMock.mockResolvedValue(invalidKey());

    await runCommand('youcommit.inputServiceKey');

    expect(ui.showInputBox).toHaveBeenCalledWith(expect.objectContaining({ password: true }));
    expect(ui.showErrorMessage).toHaveBeenCalledWith(
      'YouCommit: 当前内置服务未找到这个密钥，请核对后重新输入。',
      '重新输入密钥', '打开设置',
    );
    expect(ui.executeCommand).toHaveBeenCalledWith('workbench.action.openSettings', 'youcommit');
    expect(secretStorage.store).not.toHaveBeenCalled();
  });

  it('查询额度发现密钥无效时可重新输入，取消输入不保存也不发激活请求', async () => {
    secretStorage.get.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(invalidKey());
    ui.showErrorMessage.mockResolvedValue('重新输入密钥');
    ui.showInputBox.mockResolvedValue(undefined);

    await runCommand('youcommit.queryQuota');

    expect(ui.executeCommand).toHaveBeenCalledWith('youcommit.inputServiceKey');
    expect(ui.showInputBox).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(secretStorage.store).not.toHaveBeenCalled();
  });

  it('普通 HTTP 404 说明是接口问题，关闭通知不会执行任何命令', async () => {
    ui.showInputBox.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(new Response('<html>Not Found</html>', { status: 404 }));

    await runCommand('youcommit.inputServiceKey');

    expect(ui.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('内置服务 API 地址'), '打开设置');
    expect(ui.executeCommand).not.toHaveBeenCalled();
  });

  it('不会保存被错误服务地址返回的非额度响应', async () => {
    ui.showInputBox.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(Response.json({ ok: true }));

    await runCommand('youcommit.inputServiceKey');

    expect(ui.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('响应格式异常'), '打开设置');
    expect(secretStorage.store).not.toHaveBeenCalled();
  });

  it('激活成功才保存密钥，并去掉粘贴时多出的空白', async () => {
    ui.showInputBox.mockResolvedValue(` ${fixtureKey} `);
    fetchMock.mockResolvedValue(Response.json({ remaining: 15, total: 20 }));

    await runCommand('youcommit.inputServiceKey');

    expect(secretStorage.store).toHaveBeenCalledWith('youcommit.serviceKey', fixtureKey);
    expect(ui.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('剩余 15 次'));
  });

  it.each([
    { response: invalidKey, text: '未找到这个密钥', button: '重新输入密钥', command: 'youcommit.inputServiceKey' },
    {
      response: () => Response.json({ message: 'Quota exhausted, please purchase a new key' }, { status: 400 }),
      text: '额度已用完', button: '购买额度', command: 'youcommit.buyQuota',
    },
  ])('生成失败时为「$text」提供操作', async ({ response, text, button, command }) => {
    secretStorage.get.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(response());
    ui.showErrorMessage.mockResolvedValue(button);
    ui.showWarningMessage.mockResolvedValue(button);
    const service = new BuiltinService(new ConfigManager(), new SecretManager(secretStorage as unknown as SecretStorage));
    const onComplete = vi.fn();

    await service.generateStream('system', 'user', { onToken: vi.fn(), onComplete, onError: handleAiError });

    const notify = command === 'youcommit.buyQuota' ? ui.showWarningMessage : ui.showErrorMessage;
    expect(notify.mock.calls[0][0]).toContain(text);
    expect(notify.mock.calls[0]).toContain('打开设置');
    expect(ui.executeCommand).toHaveBeenCalledWith(command);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('流式生成遇到上游错误时，提供设置入口且不误报为服务密钥无效', async () => {
    secretStorage.get.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(new Response('data: {"error":"Invalid service key"}\n\n'));
    const service = new BuiltinService(new ConfigManager(), new SecretManager(secretStorage as unknown as SecretStorage));

    await service.generateStream('system', 'user', { onToken: vi.fn(), onComplete: vi.fn(), onError: handleAiError });

    expect(ui.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('内置服务操作失败'), '打开设置');
  });

  it('未知服务端错误使用中文描述，不在通知和日志中回显服务端正文', async () => {
    ui.showInputBox.mockResolvedValue(fixtureKey);
    fetchMock.mockResolvedValue(Response.json({ message: `Internal error with ${fixtureKey}` }, { status: 500 }));

    await runCommand('youcommit.inputServiceKey');

    expect(ui.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('HTTP 500'), '打开设置');
    expect(JSON.stringify(ui.showErrorMessage.mock.calls)).not.toContain(fixtureKey);
    expect(JSON.stringify(ui.appendLine.mock.calls)).not.toContain(fixtureKey);
  });
});
