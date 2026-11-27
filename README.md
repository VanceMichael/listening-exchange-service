# 跨展房联合试听的器材组合与可兑现预约

两个展房一日的联合试听营业资料。展商借出器材，由不同的技术和放映值班人员确认各自环节。

## 本地运行

使用 Node.js 22.23.4 与 npm。项目使用 Node.js 标准库。

```sh
npm ci --offline
npm test
npm start
```

启动入口是本地合作方演练服务，默认监听 `127.0.0.1:8080`，可通过 `PORT` 更改端口。
测试会实际请求合作方接口，并核对各来源记录间的标识与时间。所有资料均为合成数据。

## 业务资料

- [`equipment.json`](fixtures/equipment.json) 记录器材的实例、类型、兼容插口、可借时段。setupMinutes 是领用到可实际播放所需的准备时间。
- [`records.json`](fixtures/records.json) 记录发行版与演播授权。不同 edition 的 title 可相同；所列 venue 和时间是该版允许播放的范围。
- [`sessions.json`](fixtures/sessions.json) 记录展房现有提议。pair 连接同次比较的两段，used 与 compatible 是固定器材和可以提出的替代器材。共用普通席不包含辅助席。
- [`bookings.json`](fixtures/bookings.json) 记录来宾的申请与到场前条件。maxTransferMinutes 为观众能接受的两段最长间隔，minTransferMinutes 是场馆间移动下限。

## 对端接口

`GET /health` 返回对端运行状态。`GET /feeds/{source}` 返回 `{ records: [...] }`。数组是源端报送顺序，业务发生时间以记录字段为准。

- `lending` 提供字段 `notice`、`device`、`session`、`status`、`at`。
- `rights-alerts` 提供字段 `event`、`edition`、`venue`、`from`、`until`、`state`、`reportedAt`。
- `listening` 提供字段 `report`、`session`、`status`、`at`、`reservations`、`actualEdition`。

`POST /exchange/{source}` 接收 JSON 中的 `op` 和 `ref`，对应外部操作与流水。单个流水的连续请求逐次读取该流水的回执，之后重复返回最后一条。对端重启会重置本地回放位置。其他字段可随请求传给本地对端。回执的业务状态以正文为准，响应码仅表明本次交互。

| 来源 | op | ref | 业务含义 |
| --- | --- | --- | --- |
| `lender` | `status` | `TT-10:A-10` | 查询设备领还 |
| `floor` | `status` | `B-10` | 展房值班确认 |
