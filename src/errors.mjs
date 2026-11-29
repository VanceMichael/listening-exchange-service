// 业务规则错误：code 供调用方分支处理，http 给出建议响应码。
export class DomainError extends Error {
  constructor(code, message, { http = 409, details } = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.http = http;
    this.details = details;
  }
}
