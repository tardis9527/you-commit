import { AiError } from '../types';

const messages = {
  NOT_CONFIGURED: '尚未配置内置服务密钥，请先输入密钥。',
  INVALID_SERVICE_KEY: '当前内置服务未找到这个密钥，请核对后重新输入。',
  QUOTA_EXHAUSTED: '内置服务额度已用完，请购买额度并输入新的密钥。',
  SERVICE_ENDPOINT_NOT_FOUND: '未找到内置服务接口，请检查设置中的内置服务 API 地址。',
  NETWORK_ERROR: '无法连接内置服务，请检查网络和内置服务 API 地址。',
  TIMEOUT: '内置服务请求超时或已取消，请重试。',
  PARSE_ERROR: '内置服务响应格式异常，请检查内置服务 API 地址，或稍后重试。',
  EMPTY_RESPONSE: '内置服务未返回生成内容，请稍后重试。',
  UNKNOWN: '内置服务操作失败，请检查设置或稍后重试。',
};

export class BuiltinServiceError extends AiError {
  constructor(public readonly code: keyof typeof messages, status?: number) {
    const message = messages[code];
    super(code === 'UNKNOWN' && status !== undefined ? `${message}（HTTP ${status}）` : message, code, status);
    this.name = 'BuiltinServiceError';
  }

  static fromResponse(payload: unknown, status?: number): BuiltinServiceError {
    const serverMessages = typeof payload === 'object' && payload !== null
      ? ['message' in payload ? payload.message : undefined, 'error' in payload ? payload.error : undefined]
      : [payload];

    // 已部署的服务通过英文错误消息区分业务错误与同状态码的其他 HTTP 错误。
    for (const message of serverMessages) {
      if (typeof message !== 'string') continue;
      switch (message.trim().toLowerCase()) {
        case 'invalid service key':
          return new BuiltinServiceError('INVALID_SERVICE_KEY', status);
        case 'quota exhausted, please purchase a new key':
          return new BuiltinServiceError('QUOTA_EXHAUSTED', status);
      }
    }

    return new BuiltinServiceError(status === 404 ? 'SERVICE_ENDPOINT_NOT_FOUND' : 'UNKNOWN', status);
  }
}
