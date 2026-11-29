// HTTP 适配层：把排期服务暴露给展房、器材商与现场排片员。
// 业务状态以响应正文为准，HTTP 状态码只表达本次交互成败。
import { createServer } from 'node:http';
import { DomainError } from './errors.mjs';
import { PartnerClient } from './partner-client.mjs';
import * as planningModule from './planning.mjs';

async function readBody(request) {
  let bytes = '';
  for await (const chunk of request) {
    bytes += chunk;
    if (Buffer.byteLength(bytes) > 65_536) {
      throw new DomainError('invalid-payload', '请求超过 64 KiB', { http: 400 });
    }
  }
  if (!bytes) {
    return {};
  }
  try {
    return JSON.parse(bytes);
  } catch {
    throw new DomainError('invalid-payload', '请求体必须是 JSON', { http: 400 });
  }
}

function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function createApp(service, { partnerBase = process.env.PARTNER_BASE ?? null } = {}) {
  async function handler(request, response) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname;
    const body = request.method === 'POST' || request.method === 'PUT' ? await readBody(request) : {};
    const routes = router(service, { partnerBase });
    const match = routes.find(([method, pattern]) => method === request.method
      && pattern.test(path));
    if (!match) {
      return send(response, 404, { error: '找不到此入口', path });
    }
    const [, pattern, handle] = match;
    const params = path.match(pattern).groups ?? {};
    try {
      const result = await handle({ params, body, query: url.searchParams, request });
      return send(response, result.http ?? 200, result.body);
    } catch (error) {
      if (error instanceof DomainError) {
        return send(response, error.http, { error: error.message, code: error.code, details: error.details });
      }
      return send(response, 500, { error: error.message });
    }
  }
  return createServer((request, response) => {
    handler(request, response).catch((error) => send(response, 500, { error: error.message }));
  });
}

function router(service, options) {
  const ok = (body) => ({ http: 200, body });
  return [
    ['GET', /^\/health$/, () => ok({ status: 'ok', fair: service.fairId })],

    // 资料申报
    ['POST', /^\/devices$/, ({ body }) => ok(service.registerDevice(body))],
    ['GET', /^\/devices$/, () => ok({ devices: service.catalog.list() })],
    ['POST', /^\/licenses$/, ({ body }) => ok(service.registerLicense(body))],
    ['GET', /^\/licenses$/, () => ok({ grants: service.rights.grants, withdrawals: service.rights.withdrawals })],
    ['POST', /^\/sessions$/, ({ body }) => ok(service.registerSession(body))],
    ['GET', /^\/sessions$/, () => ok({ sessions: service.sessions.list() })],

    // 可行性与排片视图
    ['GET', /^\/pairs\/(?<id>[A-Za-z0-9-]+)\/feasibility$/, ({ params }) =>
      ok(evaluate(service, params.id))],
    ['GET', /^\/planner$/, () => ok({ pairs: service.plannerView() })],

    // 报名
    ['POST', /^\/bookings$/, ({ body }) => ok(service.submitBooking(body))],
    ['GET', /^\/bookings$/, () => ok({ reservations: [...service.reservations.values()] })],
    ['POST', /^\/pairs\/(?<id>[A-Za-z0-9-]+)\/waitlist\/process$/, ({ params }) =>
      ok({ promoted: service.processWaitlist(params.id) })],
    ['GET', /^\/reservations\/(?<id>[A-Za-z0-9-]+)\/view$/, ({ params }) =>
      ok(service.visitorView(params.id))],

    // 变更要约
    ['POST', /^\/offers$/, ({ body }) => ok(createOffer(service, body))],
    ['GET', /^\/offers$/, ({ query }) =>
      ok({ offers: query.get('reservation') ? service.listOffers(query.get('reservation'))
        : [...service.offers.values()] })],
    ['POST', /^\/offers\/(?<id>[A-Za-z0-9-]+)\/accept$/, ({ params }) =>
      ok(service.acceptOffer(params.id))],
    ['POST', /^\/offers\/(?<id>[A-Za-z0-9-]+)\/decline$/, ({ params }) =>
      ok(service.declineOffer(params.id))],

    // 影响面
    ['GET', /^\/admin\/recalls\/(?<device>[A-Za-z0-9-]+)$/, ({ params }) =>
      ok(service.deviceRecallImpact(params.device))],
    ['GET', /^\/admin\/rights-impact\/(?<event>[A-Za-z0-9-]+)$/, ({ params }) =>
      ok(service.rightsImpact(params.event))],

    // 报文接入
    ['POST', /^\/admin\/ingest\/(?<source>lending|rights-alerts|listening)$/, ({ params, body }) =>
      ok(ingest(service, params.source, body.records ?? []))],
    ['POST', /^\/admin\/sync$/, async ({ body }) => {
      const base = body.partnerBase ?? options.partnerBase;
      if (!base) {
        throw new DomainError('invalid-payload', '需要 partnerBase 指定本地对端', { http: 400 });
      }
      const client = new PartnerClient(base);
      const feeds = await client.pullAllFeeds();
      return ok(syncFeeds(service, feeds));
    }],

    // 重叠时段调整：先求证再放款
    ['POST', /^\/admin\/adjustments$/, async ({ body }) => {
      const base = body.partnerBase ?? options.partnerBase;
      if (!base) {
        throw new DomainError('invalid-payload', '需要 partnerBase 指定本地对端', { http: 400 });
      }
      const client = new PartnerClient(base);
      const check = await service.requestAdjustment({
        lockId: body.lockId, checks: body.checks, partnerClient: client, now: body.now,
      });
      if (!check.committed) {
        return { http: 409, body: check };
      }
      // 证据齐备才提交；只生成待观众接受的要约，系统不替观众确认
      const committed = service.commitAdjustment({
        lockId: body.lockId,
        targetPairId: body.targetPair,
        reservationIds: body.reservationIds,
      });
      return ok({ ...check, ...committed });
    }],

    // 厂商与下一展期
    ['GET', /^\/vendors\/(?<id>[A-Za-z0-9-]+)$/, ({ params }) => ok(service.vendorView(params.id))],
    ['POST', /^\/fairs\/next$/, ({ body }) => {
      const next = service.openNextFair(body.fairId ?? `${service.fairId}-next`);
      return ok({ fairId: next.fairId, devices: next.catalog.list().length,
        licenses: next.rights.grants.length });
    }],
  ];
}

function evaluate(service, pairId) {
  // 用该组任一报名的转场约束复核，不带报名时只看硬条件
  const booking = [...service.reservations.values()].find((r) => r.pair === pairId) ?? null;
  const { evaluatePair } = planningModule;
  return evaluatePair(pairId, {
    catalog: service.catalog, custody: service.custody, rights: service.rights,
    sessions: service.sessions, proposals: service.sessions.list(),
  }, booking);
}

function createOffer(service, body) {
  switch (body.type) {
    case 'shorten':
      return service.proposeShorten(body.reservation, body.windows);
    case 'reschedule':
      return service.proposeReschedule(body.reservation, body.targetPair);
    case 'split':
      return service.proposeSplit(body.reservation, body.session);
    case 'makeup':
      return service.proposeMakeup(body.reservation, body.session);
    default:
      throw new DomainError('invalid-payload',
        `不支持的要约类型 ${body.type}，应为 shorten/reschedule/split/makeup`, { http: 400 });
  }
}

function ingest(service, source, records) {
  if (source === 'lending') {
    return { source, applied: service.ingestLendingFeed(records) };
  }
  if (source === 'rights-alerts') {
    return { source, applied: service.ingestRightsFeed(records) };
  }
  return { source, applied: service.ingestListeningFeed(records) };
}

function syncFeeds(service, feeds) {
  const lending = service.ingestLendingFeed(feeds.lending);
  const rights = service.ingestRightsFeed(feeds['rights-alerts']);
  const listening = service.ingestListeningFeed(feeds.listening);
  const waitlist = [...new Set([...service.reservations.values()]
    .filter((r) => r.state === 'waitlisted').map((r) => r.pair))]
    .flatMap((pairId) => service.processWaitlist(pairId));
  return {
    ingested: {
      lending: lending.map((r) => r.notice),
      'rights-alerts': rights.map((r) => r.event),
      listening: listening.map((r) => r.report),
    },
    waitlistPromotions: waitlist,
  };
}
