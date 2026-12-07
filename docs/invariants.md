# JUFE OFFER 隐式不变量清单、反例与形式化验证

本文档记录 `jufe-offer` 核心链路中的隐式不变量、排查出的真实反例（含 R1 独立对抗审计发现的 3 个 P0、3 个 P1、3 个 P2 反例）、修复方案及对应的属性测试 / 并发集成测试证明。

---

## 不变量 1：候选资源审批的单次发布与原子状态迁移（反例 1）

### 形式化规约

对任意处于 `PENDING` 状态的候选记录 $c$，当 $N \ge 1$ 个并发请求同时调用 `approveCandidate(c.id)` 时：

1. 至多有 **1** 个请求返回成功，其余 $N-1$ 个请求必须返回状态冲突错误（`CandidateStateConflictError` → HTTP `409`）；
2. 数据库中最终仅存在 **1** 条由 $c$ 创建的 `Resource` 记录，且 $c.\text{status} = \text{APPROVED}$、$c.\text{resourceId}$ 指向该唯一资源；
3. 审批提交完成后，站内资源读路径（`GET /api/resources` 与 `GET /api/calendar.ics`）必须立即可见新资源，不存在脏缓存窗口。

### 发现的反例

- 旧 `src/lib/candidates.ts` 在事务内先 `findUnique` 再先 `resource.create`，最后才 `candidate.updateMany`，在 SQLite 默认 `DEFERRED` 事务下存在读升写锁竞态，且审批/入库未触发缓存失效；
- `ingestCandidate` 仅对 `P2002` 重试，未覆盖并发写时的瞬时 `SQLITE_BUSY`/`P2034`。

### 修复与证明

- 在 `prisma.$transaction` 内将 `tx.candidate.updateMany({ where: { id: candidateId, status: CandidateStatus.PENDING }, data: { status: CandidateStatus.APPROVED, ... } })` 提前为**首条写语句**，仅当 `claimed.count === 1` 时才检查 URL 冲突并创建 `Resource`（冲突时整事务自动回滚）；
- `approveCandidate` 与 `ingestCandidate` 共同复用 `isRetryableTransactionError`，对瞬时 `SQLITE_BUSY`/`P2034` 做 6 次有界退避重试；提交后同步调用 `invalidateResourceIndex()`；
- **验证证据**：[`tests/concurrency-and-invariants.test.ts`](../tests/concurrency-and-invariants.test.ts) 在真实独立 SQLite 数据库上以 12 路并发 `approveCandidate` 断言恰好 1 次成功、11 次 `CandidateStateConflictError`、`prisma.resource.count === 1` 且缓存立即可见。

---

## 不变量 2：DDL `Asia/Shanghai` 23:59 边界与日历合法性（反例 2）

### 形式化规约

1. **区间合法性**：对任意资源，$(\text{startsAt} \neq \varnothing \land \text{deadlineAt} \neq \varnothing) \implies \text{startsAt} \le \text{deadlineAt}$；
2. **跨日边界不早判过期**：北京时间（`Asia/Shanghai`，固定 UTC+8）某日纯日期截止 $D$（`YYYY-MM-DD`）归一至 $D\text{T}23:59:59+08:00$（UTC 为 $D\text{T}15:59:59\text{Z}$）；对任意 $t \le D\text{T}23:59:59+08:00$ 必有 `isPastDeadline(D, t) === false`；
3. **日历溢出拒绝**：无论是否携带显式时区偏移，非法日历日期（如 `2026-02-30`、`2026-02-30T23:59:59+08:00`、`2026-04-31T12:00:00Z`）一律返回 `null`，绝不允许 JS `Date` 静默滚转到下月；
4. **表单往返一致性**：任意北京时间墙钟字符串 $s = \text{YYYY-MM-DDTHH:mm}$ 满足 `formatShanghaiDateTimeLocal(parseShanghaiDateTimeInput(s)) === s`，与宿主本地时区无关。

### 修复与证明

- [`src/lib/deadline.ts`](../src/lib/deadline.ts) 统一执行 `isValidCalendarDate` 闰年/月份天数校验、显式 `+08:00` 解析与 `Asia/Shanghai` 格式化；
- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 5）覆盖 23:58:59 / 23:59:59 / 00:00:00 跨日边界、带显式偏移溢出日期拒绝、闰年 `2024-02-29` 及 200 组 `fast-check` 往返与区间单调性属性测试。

---

## 不变量 3：SSRF 闭合性、连接层 IP 固定与零 ReDoS 边界（反例 3 + R1 P0/P1 修复）

### 形式化规约

对任意外部 URL $u$ 及其 3xx 重定向跳转链 $u_0 \to u_1 \to \dots \to u_k$（$k \le \text{maxRedirects}$）：

1. **协议与主机闭合**：仅允许 `http:`/`https:`，禁止 `username/password`、本地/内网主机后缀（`.localhost`/`.local`/`.internal`/`.arpa`）与无点单标签内网名；
2. **IPv4 全保留段拒绝 + IPv6 严格全球单播白名单**：
   - IPv4 拒绝全部 IANA 特殊用途 CIDR（`0/8`、`10/8`、`100.64/10`、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.88.99/24`、`192.168/16`、`198.18/15`、`198.51.100/24`、`203.0.113/24`、`224+/4`）；
   - IPv6 采用**严格白名单**：仅放行全球单播 `2000::/3`（`(g0 & 0xe000) === 0x2000`），并显式拒绝其中保留子段（`2001::/32` Teredo、`2001:2::/48` Benchmarking、`2001:10::/28`..`2001:20::/28` ORCHID、`2001:db8::/32` Doc、内嵌非公网 IPv4 的 `2002::/16` 6to4）；一切非全球单播地址（含 `::ffff:0:127.0.0.1`、`::ffff:0:169.254.169.254`、`4000::1`、`fc00::/7`、`fe80::/10`）100% 拒绝；
3. **抗 TOCTOU DNS Rebinding（连接层 IP 固定）**：`assertSafePublicUrl` 单次解析并校验全部 A/AAAA 记录后返回 `{ url, address, family }`；`safeFetchPublicUrl` 通过 `node:http`/`node:https` 自定义 `createPinnedLookup(address, family)` 钩子将 TCP 建连强制绑定到首次校验通过的 `(address, family)`，同时保持 `Host` 与 TLS `servername` (SNI) 正确，杜绝二次 DNS 查询改道；
4. **重定向与资源卫生**：整条重定向链共享单一 `AbortSignal.timeout(timeoutMs)` 总预算；跨源 3xx 自动剥离 `Authorization`/`Cookie`/`Proxy-Authorization`；3xx 与超大 `Content-Length` 显式取消/销毁响应流；流式字节数严格截断在 `maxBytes`；
5. **全路径一致覆盖**：`POST /api/link-metadata`（匿名请求绝不附带具私库权限的 `GITHUB_TOKEN`，仅允许显式无权只读变量 `GITHUB_PUBLIC_METADATA_TOKEN`；限流桶 Map 上限 2,048 条并取最右代理 IP + 全局兜底桶）与 `scripts/friend-link-bot.ts`（`verifyReciprocalLink` 遇到 `SsrfValidationError` 立即中止绝不回退浏览器；`fetchPageText` 与 `renderPageWithBrowser` 的 `context.route("**/*", ...)` 全程经由 IP 固定的 `safeFetchPublicUrl` 拉取并以 `route.fulfill()` 回填，零 `route.continue()`，非 `http/https` 与非 `GET/HEAD` 直接 `route.abort("blockedbyclient")`，彻底阻断 Chromium 服务端 302 跳转私网绕过）均复用同一真源；
6. **线性时间 HTML 解析（零 ReDoS）**：[`src/lib/link-metadata.ts`](../src/lib/link-metadata.ts) 仅扫描 `<head>` 或前 64 KiB，采用单趟无重叠闭合标签状态机解析 `<meta>` 与成对引号属性，并做单趟 HTML 实体解码（杜绝 `&amp;lt;` 双重解码与单引号截断）。

### 验证证据

- [`tests/properties.test.ts`](../tests/properties.test.ts)（Property 4）：300 组 `fast-check` 私有 IPv4 + 200 组非 `2000::/3` IPv6 随机样本 + R1 4 条实测 IPv6 绕过样本 + TTL=0 DNS Rebinding 固定校验 + 跨源头剥离 + 3xx 响应体取消 + 友链机器人 Playwright 路由守卫 + 64 KiB 恶意 `<meta property="og:title" ` 重复串 `< 20ms`（原 7,708 ms）+ 限流桶有界容量 + 零 `GITHUB_TOKEN` 泄漏断言。

---

## 不变量 4：资源倒排索引语义等价性 + 跨进程缓存一致性

### 形式化规约

1. **检索语义等价**：对任意资源集合 $R$ 和任意查询组合 $Q = (q, \text{category}, \text{featured}, \text{sort})$，`createResourceIndex(R).query(Q)` 的输出序列与 4 列暴力扫描完全一致；
2. **进程内强一致**：单调递增 `generation` 保证写后立即可见且旧在途冷加载无法覆盖新状态；
3. **跨进程新鲜度（R1 P1-3 修复）**：[`src/lib/resource-index.ts`](../src/lib/resource-index.ts) 为 `cachedIndex` 引入 60 秒硬 TTL，并每 2 秒节流查询一次连接池无关的轻量表指纹（`Resource` 与 `RepositoryProfile` 的 `COUNT(*)` + `MAX(updatedAt)`）——热路径 2 秒内 0 次 DB 往返保持 `< 1ms` HTTP TTFB，外部进程（如 `pnpm sync:campus-projects` 或数据库迁移）写库后 ≤ 2 秒内自动感知变更并重建索引。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 1，350 组随机查询）+ [`tests/concurrency-and-invariants.test.ts`](../tests/concurrency-and-invariants.test.ts)（独立第二 `PrismaClient` 连接写库后触发跨进程版本指纹自动刷新实测）。

---

## 不变量 5：标签序列化规范化幂等性

### 形式化规约

对任意混含中英文逗号（`,` / `，`）、多余空白与大小写重复的输入 $T$：

- $\text{parseTags}(\text{stringifyTags}(T)) = \text{normalizeTags}(T)$；
- $\text{stringifyTags}(\text{parseTags}(\text{stringifyTags}(T))) = \text{stringifyTags}(T)$；
- 输出无空串、无首尾空白、无内嵌逗号、无忽略大小写后的重复项。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 2，450 组 `fast-check` 用例）。

---

## 不变量 6：RFC 5545 `.ics` 转义、折行与 `VALARM` 触发基准

### 形式化规约

对任意含中英文、Emoji、逗号、分号、反斜杠、CRLF 注入探针的数据：

1. 全文严格 `\r\n` 行尾，无裸 `\n`/`\r`，防注入伪造 `BEGIN:VEVENT`；
2. 任意物理行 UTF-8 长度 $\le 75$ octets，绝不切裂多字节字符（无 `\uFFFD`），按 `\r\n ` 展开可无损还原；
3. 当资源含 `deadlineAt` 时，`VALARM` 使用 `TRIGGER;RELATED=END:-P1D`（相对截止时间前 1 天触发，而非开始时间）；`GET /api/calendar.ics` 同时对齐 `shouldUseRemoteResources()` 远端代理语义。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 3，400 组 `fast-check` 用例 + `TRIGGER;RELATED=END:-P1D` 断言）。
