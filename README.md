# 跨展房联合试听的器材组合与可兑现预约

两个展房一日的联合试听营业资料。展商借出器材，由不同的技术和放映值班人员确认各自环节。
本服务给展房、器材商、发行商和报名观众共用：承接排期、报名、现场核对与变更，并接入本地两类报文。

## 本地运行

使用 Node.js 22.23.4 与 npm。项目只使用 Node.js 标准库，无第三方依赖。

```sh
npm ci --offline
npm test
npm start            # 排期服务，默认 127.0.0.1:8080，PORT 可改
npm run start:partner # 本地合作方演练对端（报文与逐次回执），同样默认 8080
```

排期服务启动时用 `fixtures/` 的合成资料播种展期 `fair-2027`。
需要联动对端时，先在另一个端口启动 partner，再用 `PARTNER_BASE` 或请求体里的 `partnerBase` 指向它。

## 模块划分

| 模块 | 职责 |
| --- | --- |
| `src/time.mjs` | ISO 时间、半开区间相交/合并/扣减/完整覆盖判断 |
| `src/rights.mjs` | 发行商授权与撤权台账，按 edition+场地+时段独立生效 |
| `src/custody.mjs` | 器材目录（插口、setupMinutes、可借窗口）与领还流水台账 |
| `src/sessions.mjs` | 展房节目提议、pair 比较不变量、观众转场上下限 |
| `src/planning.mjs` | 单节目/整组比较可行性，枚举公告允许的器材配置 |
| `src/service.mjs` | 聚合根：报名、候补、变更要约、报文入账、影响面、下一展期 |
| `src/partner-client.mjs` | 拉取两类报文、按流水逐次读取对端回执 |
| `src/server.mjs` / `src/index.mjs` | HTTP 适配层与启动入口 |
| `src/partner.mjs` | 原有本地对端演练服务，保持不变 |

## 关键业务规则落在哪里

- **有条件可比**：pair 两段必须同 edition、同 track（`checkPairInvariants`）；
  器材替换只允许在节目公告的 `compatible` 名单内，且唱机输出口要被放大器接受（`buildConfigurations`、`portViolations`）。
- **预热保护**：器材可借窗口必须覆盖“提前 `setupMinutes` 领用 → 节目结束”，预热期被召回/占用即阻断（`planningInterval`、`CustodyLedger.conflict`）。
- **整笔席位**：一笔报名的普通席与辅助席同场；席位不足或任一环节不可履约时一整笔进候补，不部分确认。
- **完整比较才承诺**：`evaluatePair` 要求两段都有可履约配置、转场间隔落在观众的 `min/maxTransferMinutes` 内、席位与器材占用全部通过。
- **变更需明确接受**：缩短/改场/拆单场/补听都先生成 `pending` 要约，接受瞬间重新复核，只有 `acceptOffer` 才改报名；拒绝或不可履约的要约不动原安排。
- **器材调回**：`deviceRecallImpact` 列出固定配置被打断的节目、是否还有公告内替代可救，以及未归还前设备仍由哪处占着。
- **授权半段撤权**：撤权只扣同 edition、同场地、相交时段；同名其他 edition 不能顶替，其他节目不受影响（`rightsImpact`、`proposeMakeup` 校验原条件）。
- **部分履行**：现场 `opened/finished` 写履行段，其后另一段 `cancelled` 时报名进入 `broken`；已履行记录可查、已用席位计入售出不重售，候补只在“整笔空出且仍可履约”时递补。
- **重叠调整不双承诺**：`requestAdjustment` 必须从对端拿到非 `unknown` 的现场归还/取消证据，否则返回 409 不放款；同一 `lockId` 串行锁定。
- **三视图分离**：`visitorView` 区分公告条件、受邀替代、现场实听（含 `actualEdition`）。
- **下一展期**：`openNextFair` 只带走器材与授权申报，报名、领还、回报等交易状态全部重置。

## HTTP 接口

业务状态以响应正文为准，HTTP 状态码只表达本次交互成败（409 多为规则冲突，404 为资料不存在，400 为请求格式问题）。

- 申报：`POST /devices`、`POST /licenses`、`POST /sessions`；`GET /devices|licenses|sessions`
- 排片：`GET /planner`、`GET /pairs/{pair}/feasibility`
- 报名：`POST /bookings`、`GET /bookings`、`POST /pairs/{pair}/waitlist/process`、`GET /reservations/{id}/view`
- 要约：`POST /offers`（type 为 `shorten|reschedule|split|makeup`）、`GET /offers`、
  `POST /offers/{id}/accept`、`POST /offers/{id}/decline`
- 影响面：`GET /admin/recalls/{device}`、`GET /admin/rights-impact/{event}`
- 报文：`POST /admin/ingest/{lending|rights-alerts|listening}`、`POST /admin/sync`（从对端拉齐三类报文，幂等）
- 调整：`POST /admin/adjustments`（先向对端求证，证据不足返回 409；通过后可附带 `targetPair` 生成改场要约）
- 厂商与展期：`GET /vendors/{supplier}`、`POST /fairs/next`

## 对端接口（原有演练服务）

`GET /health`、`GET /feeds/{source}` 返回 `{ records: [...] }`，业务发生时间以记录字段为准。

- `lending`：`notice`、`device`、`session`、`status`、`at`
- `rights-alerts`：`event`、`edition`、`venue`、`from`、`until`、`state`、`reportedAt`
- `listening`：`report`、`session`、`status`、`at`、`reservations`、`actualEdition`

`POST /exchange/{source}` 接收 `op` 与 `ref`，单个流水的连续请求逐次读取回执，之后重复返回最后一条。

| 来源 | op | ref | 业务含义 |
| --- | --- | --- | --- |
| `lender` | `status` | `TT-10:A-10` | 查询设备领还 |
| `floor` | `status` | `B-10` | 展房值班确认 |

## 测试

- `test/data.test.mjs`、`test/partner.test.mjs`：原有资料一致性与对端协议
- `test/engine.test.mjs`：承诺条件、转场、席位整笔、预热窗口、插口、要约接受/拒绝
- `test/feeds.test.mjs`：报文排序幂等、调回占用、半段撤权、部分履行、补听原条件、候补整笔、下一展期
- `test/narrative.test.mjs`：用 fixtures 复现当天完整叙事
- `test/http.test.mjs`：真实起两个服务，覆盖同步、重叠调整求证、三视图与撤权影响面
