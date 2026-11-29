// 本地对端客户端：承接两类报文（feeds 拉取）与逐次回执的求证流水（exchange）。
export class PartnerClient {
  constructor(baseUrl, { fetchImpl = fetch } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
  }

  async feed(source) {
    const response = await this.fetchImpl(`${this.baseUrl}/feeds/${source}`);
    if (!response.ok) {
      throw new Error(`对端 feeds/${source} 返回 ${response.status}`);
    }
    const body = await response.json();
    return body.records;
  }

  async pullAllFeeds() {
    const [lending, rightsAlerts, listening] = await Promise.all([
      this.feed('lending'),
      this.feed('rights-alerts'),
      this.feed('listening'),
    ]);
    return { lending, 'rights-alerts': rightsAlerts, listening };
  }

  // 单个流水的连续请求逐次读取回执；对端负责回放位置，这里只转发
  async exchange(source, op, ref, extra = {}) {
    const response = await this.fetchImpl(`${this.baseUrl}/exchange/${source}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op, ref, ...extra }),
    });
    return { http: response.status, body: await response.json() };
  }
}
