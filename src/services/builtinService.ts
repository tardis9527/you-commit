import * as vscode from 'vscode';
import type { StreamCallback } from '../types';
import type { ConfigManager, SecretManager } from '../config';
import { log } from '../utils/logger';
import { BuiltinServiceError } from './builtinServiceError';

const REQUEST_TIMEOUT_MS = 30_000;

export interface QuotaInfo {
  remaining: number;
  total: number;
}

export type QuotaUpdateListener = (remaining: number) => void;

let quotaUpdateListener: QuotaUpdateListener | undefined;

export function onQuotaUpdate(listener: QuotaUpdateListener): void {
  quotaUpdateListener = listener;
}

export class BuiltinService {
  private readonly machineId: string;

  constructor(
    private readonly configManager: ConfigManager,
    private readonly secretManager: SecretManager,
  ) {
    this.machineId = vscode.env.machineId;
  }

  private get serviceUrl(): string {
    return this.configManager.getBuiltinServiceUrl().replace(/\/+$/, '');
  }

  async activate(key: string): Promise<QuotaInfo> {
    return this.requestQuota('/api/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, machineId: this.machineId }),
    });
  }

  async queryQuota(): Promise<QuotaInfo> {
    const key = await this.secretManager.getServiceKey();
    if (!key) {
      throw new BuiltinServiceError('NOT_CONFIGURED');
    }

    const params = new URLSearchParams({ key, machineId: this.machineId });
    return this.requestQuota(`/api/quota?${params}`);
  }

  private async requestQuota(path: string, options?: RequestInit): Promise<QuotaInfo> {
    let response: Response;
    try {
      response = await fetch(`${this.serviceUrl}${path}`, options);
    } catch {
      throw new BuiltinServiceError('NETWORK_ERROR');
    }

    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw BuiltinServiceError.fromResponse(body, response.status);
    }
    if (typeof body !== 'object' || body === null ||
        !('remaining' in body) || typeof body.remaining !== 'number' ||
        !('total' in body) || typeof body.total !== 'number') {
      throw new BuiltinServiceError('PARSE_ERROR');
    }
    return { remaining: body.remaining, total: body.total };
  }

  async generateStream(
    systemPrompt: string,
    userPrompt: string,
    callback: StreamCallback,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    const key = await this.secretManager.getServiceKey();
    if (!key) {
      callback.onError(new BuiltinServiceError('NOT_CONFIGURED'));
      return;
    }

    const url = `${this.serviceUrl}/api/generate`;
    log('Builtin service generation request');

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      if (abortSignal) {
        abortSignal.addEventListener('abort', () => controller.abort());
      }

      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key,
          machineId: this.machineId,
          systemPrompt,
          userPrompt,
        }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timeoutId));

      if (!response.ok) {
        const body: unknown = await response.json().catch(() => undefined);
        throw BuiltinServiceError.fromResponse(body, response.status);
      }

      if (!response.body) {
        callback.onError(new BuiltinServiceError('EMPTY_RESPONSE'));
        return;
      }

      await this.parseSSEStream(response.body, callback);
    } catch (error) {
      if (error instanceof BuiltinServiceError) {
        callback.onError(error);
      } else if (error instanceof DOMException && error.name === 'AbortError') {
        callback.onError(new BuiltinServiceError('TIMEOUT'));
      } else {
        callback.onError(new BuiltinServiceError('NETWORK_ERROR'));
      }
    }
  }

  private async parseSSEStream(
    body: ReadableStream<Uint8Array>,
    callback: StreamCallback,
  ): Promise<void> {
    let fullText = '';
    let callbackSent = false;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    const handleData = (data: string): boolean => {
      if (data === '[DONE]') {
        if (!callbackSent) {
          callbackSent = true;
          if (fullText.length === 0) {
            callback.onError(new BuiltinServiceError('EMPTY_RESPONSE'));
          } else {
            callback.onComplete(fullText);
          }
        }
        return true;
      }

      try {
        const parsed = JSON.parse(data) as {
          error?: string | { message?: string };
          token?: string;
          remaining?: number;
          done?: boolean;
          choices?: Array<{
            delta?: { content?: string | null };
            text?: string | null;
          }>;
        };

        // 服务密钥在返回 SSE 之前校验，流中的错误来自生成阶段。
        if (parsed.error) {
          callbackSent = true;
          callback.onError(new BuiltinServiceError('UNKNOWN'));
          return true;
        }

        const token = parsed.token || parsed.choices?.[0]?.delta?.content || parsed.choices?.[0]?.text || '';
        if (token) {
          fullText += token;
          callback.onToken(token);
        }
        if (parsed.remaining !== undefined && quotaUpdateListener) {
          quotaUpdateListener(parsed.remaining);
        }
        if (parsed.done && fullText.length > 0 && !callbackSent) {
          callbackSent = true;
          callback.onComplete(fullText);
          return true;
        }
      } catch {
        // SSE 可能把一条 JSON 拆到多个 chunk；未能解析的行交由后续 chunk 拼接。
      }
      return false;
    };

    const handleLine = (line: string): boolean => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) return false;
      return handleData(trimmed.slice(5).trimStart());
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (handleLine(line)) {
            return;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (buffer && !callbackSent) {
      handleLine(buffer);
    }

    if (!callbackSent) {
      callbackSent = true;
      if (fullText.length === 0) {
        callback.onError(new BuiltinServiceError('EMPTY_RESPONSE'));
      } else {
        callback.onComplete(fullText);
      }
    }
  }
}
