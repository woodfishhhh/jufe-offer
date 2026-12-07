# JUFE OFFER 隐式不变量清单、反例与形式化验证

本文档记录 `jufe-offer` 核心链路中的隐式不变量、排查出的真实反例、修复方案及对应的属性测试 / 并发集成测试证明。

---

## 不变量 1：候选资源审批的单次发布与原子状态迁移（反例 1）

### 形式化规约

对任意处于 `PENDING` 状态的候选记录 $c$，当 $N \ge 1$ 个并发请求同时调用 `approveCandidate(c.id)` 时：

1. 至多有 **1** 个请求返回成功，其余 $N-1$ 个请求必须返回状态冲突错误（`CandidateStateConflictError` → HTTP `409`）；
2. 数据库中最终仅存在 **1** 条由 $c$ 创建的 `Resource` 记录，且 $c.\text{status} = \text{APPROVED}$、$c.\text{resourceId}$ 指向该唯一资源；
3. 审批提交完成后，站内资源读路径（`GET /api/resources` 与 `GET /api/calendar.ics`）必须立即可见新资源，不存在脏缓存窗口。

### 发现的反例

旧实现 `src/lib/candidates.ts` 中：

1. `approveCandidate` 在事务内先执行 `findUnique`（读），再在 `publishCandidate` 里先执行 `tx.resource.create(data)`，最后才执行 `tx.candidate.updateMany({ where: { id, status: 'PENDING' } })`。在 SQLite 默认 `DEFERRED` 事务下，两路并发读会同时看到 `PENDING`，升级写锁时产生 `SQLITE_BUSY` 竞态错误，且先创建 `Resource` 再校验状态迁移违反“先占锁/迁移状态、后产生副作用”的线性化原则；
2. 审批通过与自动入库未触发资源检索缓存失效，引入读缓存后会导致新发布资源在缓存过期前不可见。

### 修复与证明

- 在 `prisma.$transaction` 内将条件原子状态迁移 `tx.candidate.updateMany({ where: { id: candidateId, status: CandidateStatus.PENDING }, data: { status: CandidateStatus.APPROVED, ... } })` 提前为**第一条语句**；仅当 `claimed.count === 1` 时才允许继续检查 URL 冲突并创建 `Resource`（若 URL 冲突抛出 `CandidateResourceConflictError`，整事务自动回滚，`Candidate` 恢复 `PENDING`）；
- 对 SQLite 极端并发下的瞬时写锁冲突（`P2034` / `SQLITE_BUSY`）执行有界重试，确保所有竞争失败方均稳定收敛到 `CandidateStateConflictError`；
- 事务提交后立即同步调用 `invalidateResourceIndex()`。
- **验证证据**：[`tests/concurrency-and-invariants.test.ts`](../tests/concurrency-and-invariants.test.ts) 在真实独立 SQLite 数据库上以 `Promise.allSettled` 发起 **12 路并发** `approveCandidate`，断言恰好 1 次成功、11 次 `CandidateStateConflictError`、`prisma.resource.count === 1`，且随后 `getResourceIndex()` 立即命中新资源。

---

## 不变量 2：DDL `Asia/Shanghai` 23:59 边界与时间区间单调性（反例 2）

### 形式化规约

1. **区间合法性**：对任意资源，$(\text{startsAt} \neq \varnothing \land \text{deadlineAt} \neq \varnothing) \implies \text{startsAt} \le \text{deadlineAt}$；
2. **跨日边界不早判过期**：以北京时间（`Asia/Shanghai`，固定 UTC+8 无夏令时）表示的某日截止日期 $D$（`YYYY-MM-DD`），其标准截止瞬间为 $D\text{T}23:59:59+08:00$（UTC 为 $D\text{T}15:59:59\text{Z}$）。对任意时刻 $t \le D\text{T}23:59:59+08:00$，必有 `isPastDeadline(D, t) === false`；仅当 $t > D\text{T}23:59:59+08:00$ 时才进入 `expired` 状态；
3. **表单往返一致性**：任意北京时间墙钟时间字符串 $s = \text{YYYY-MM-DDTHH:mm}$，经 `parseShanghaiDateTimeInput` 存库（UTC ISO）再经 `formatShanghaiDateTimeLocal` 回填，必满足 $\text{format}(\text{parse}(s)) = s$，与运行环境/浏览器本地时区无关。

### 发现的反例

- 旧 `src/components/resources/resource-form-dialog.tsx` 使用 `date.getFullYear()/getHours()` 与 `new Date(value).toISOString()`，当管理员或构建环境处于 UTC 或其他时区时，输入 `2026-10-01T23:59` 会按宿主时区偏移 8 小时，导致跨日 23:59 边界提前一天被判为已截止；
- 旧 `src/lib/resources.ts` 中 `formatUpdatedAt` 未指定 `timeZone: "Asia/Shanghai"`；直接解析日期字符串 `"2026-10-01"` 会被 JS 解析为 `2026-10-01T00:00:00Z`（北京时间当日 `08:00`），同样导致当天下午就被误判过期。

### 修复与证明

- 新增 `src/lib/deadline.ts` 作为全站唯一时间真源，显式按 `+08:00` 解析无偏移日期/时间（纯日期截止默认 `23:59:59+08:00`，拒绝 `2026-02-30` 等溢出日期），并以 `Intl.DateTimeFormat(..., { timeZone: "Asia/Shanghai" })` 统一格式化与回填；
- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 5）覆盖 `2026-10-01T23:58:59+08:00`、`23:59:59+08:00`、`2026-10-02T00:00:00+08:00` 边界断言，以及 200 组 `fast-check` 随机日期往返与时间区间单调性属性测试。

---

## 不变量 3：链接元数据抓取的 SSRF 闭合性（反例 3）

### 形式化规约

对任意外部传入的 URL $u$ 以及请求过程中的任意 HTTP 3xx 重定向跳转链 $u_0 \to u_1 \to \dots \to u_k$（$k \le 3$）：

1. 协议集合严格闭合于 $\{\text{http:}, \text{https:}\}$，禁止携带 `username/password`；
2. 禁止任意回环、私有（RFC 1918）、链路本地 / 云元数据（`169.254.0.0/16`）、CGNAT（`100.64.0.0/10`）、组播与保留 IPv4，禁止 IPv6 未指定/回环/ULA（`fc00::/7`）/链路本地（`fe80::/10`）/NAT64/Teredo/6to4 内嵌私有 IPv4 与 IPv4-mapped IPv6（`::ffff:0:0/96`，含点分十进制与十六进制写法）；
3. 域名 DNS 解析返回的所有 A/AAAA 记录必须 100% 为公网地址（防 DNS Rebinding）；
4. 每次重定向重新执行 URL + DNS 双重校验，单次请求强制超时上限（`5000ms`）与流式响应体积上限（`256 KiB`）。

### 发现的反例

- 仅靠客户端 `host !== "localhost" && host !== "127.0.0.1"` 的黑名单检查可被 `http://[::ffff:7f00:1]/`、`http://169.254.169.254/`、`http://2130706433/`、`http://0x7f000001/`、302 跳转至云元数据地址或 DNS 重绑定轻松绕过。

### 修复与证明

- 新增 `src/lib/ssrf.ts` 完整实现 IANA 特殊用途 IPv4/IPv6 CIDR 解析（含十六进制与 6to4 内嵌 IPv4 提取）、DNS 全记录校验、手动重定向逐跳校验、超时与流式字节截断；`POST /api/link-metadata` 与 `scripts/friend-link-bot.ts` 共同复用该单一真源；
- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 4）使用 `fast-check` 生成 300 组私有/保留 IPv4 及其 `::ffff:` / 十六进制 / `2002::` 变体，结合非 HTTP(S) 协议、DNS Rebinding 与 302 跳云元数据用例，验证 100% 抛出 `SsrfValidationError`。

---

## 不变量 4：资源倒排索引与全表扫描语义等价性 + 缓存强一致

### 形式化规约

1. **检索语义等价**：对任意资源集合 $R$ 和任意查询参数 $Q = (q, \text{category}, \text{featured}, \text{sort})$，倒排索引 `createResourceIndex(R).query(Q)` 的输出序列必须与 4 列子串暴力扫描参考实现完全一致（包含排序与 `id` 确定性平局规则）；
2. **写后读一致性（防脏缓存回灌）**：缓存状态维护单调递增代数 `generation`。任意写操作（`POST/PATCH/DELETE /api/resources`、`approveCandidate`、`ingestCandidate` 发布）立即调用 `invalidateResourceIndex()` 递增 `generation` 并清空缓存与在途加载；在旧 `generation` 启动的冷加载即使晚于写操作返回，也因 `state.generation !== loadGeneration` 而绝不会覆盖写后最新状态。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 1，350 组随机数据集与查询组合）+ [`tests/concurrency-and-invariants.test.ts`](../tests/concurrency-and-invariants.test.ts)。

---

## 不变量 5：标签序列化规范化幂等性

### 形式化规约

对任意标签数组或混含中英文逗号（`,` / `，`）、多余空白与大小写重复的输入 $T$：

- $\text{parseTags}(\text{stringifyTags}(T)) = \text{normalizeTags}(T)$；
- $\text{stringifyTags}(\text{parseTags}(\text{stringifyTags}(T))) = \text{stringifyTags}(T)$；
- 输出中不含空串、首尾空白、内嵌逗号或忽略大小写后的重复项。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 2，450 组 `fast-check` 属性用例）。

---

## 不变量 6：RFC 5545 `.ics` 转义与 UTF-8 75 字节折行完整性

### 形式化规约

对任意包含中英文、Emoji、逗号、分号、反斜杠与换行符的资源数据，生成的 `.ics` 流满足：

1. 全文严格使用 `\r\n`（CRLF）行尾，不存在裸 `\n` 或 `\r`；
2. 任意物理行 UTF-8 字节长度 $\le 75$ octets，且折行绝不切裂多字节 UTF-8 字符或代理对（无 `\uFFFD`）；
3. 折叠后按 RFC 5545 §3.1 展开（移除 `\r\n `）可无损还原原始逻辑属性行。

- **验证证据**：[`tests/properties.test.ts`](../tests/properties.test.ts)（Property 3，400 组 `fast-check` 属性用例）。
