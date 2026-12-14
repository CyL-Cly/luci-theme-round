# 交接：luci-theme-round 审计发现待修

## 目的

本对话完成了一轮对照 LuCI 25.12 上游源码的审计（两张 CodeBuddy 只读工单 + 我在真机上的逐条实证）。下面是要在新对话里**验证并修复**的清单。

新对话请先读本文件，再按「验证方法」逐条实证，确认后按「修复」动手。**不要盲信本文件的结论**——本轮已抓到两张工单各有一条危险误报，凡结论都要自己复验。

## 仓库与部署

- 仓库根：`E:/code/html/luci-round`
- 主题源码：`htdocs/luci-static/round/{cascade,mobile,custom}.css`、`htdocs/luci-static/resources/`、`ucode/template/themes/round/`、`root/`
- 上游对照源（**只读参考，不要改**）：`E:/code/html/luci-round/luci-openwrt-25.12/`（已加进 `deploy.py` 的 `EXCLUDE_DIRS`，不会参与构建）
- 部署：`python deploy.py`（默认流式同步 → hkserver 构建 → 装到 router0）。已确认可用。
  - `--git` 模式走 GitHub clone；`--build-only` 只构建；`--bump` 自动升 PKG_RELEASE
- 路由器：`ssh router0`（免密可用）。主题装于 `/www/luci-static/round/`、`/usr/share/ucode/luci/template/themes/round/`
- 当前版本：**r19**（`Makefile` `PKG_RELEASE:=19`）
- 当前 git HEAD：`72b4c11`。工作区仅有未跟踪的 `luci-openwrt-25.12/` 与 `shimmering-splashing-lollipop.md`

## 上一轮已完成（勿重做）

| commit | 内容 |
|---|---|
| `10809f9` | 刷机页上传进度条 modal 内塌陷修复（`.modal > .cbi-progressbar` 豁免 padding） |
| `72b4c11` | `deploy.py` 排除 `luci-openwrt-25.12` 参考源 |

已在 r19 上验证通过：刷机页上传进度条正常推进。

---

## 待修清单

### FIX-1（真 bug，优先）round-cache.uc 月份 off-by-one

**文件**：`root/usr/share/ucode/luci-round/round-cache.uc:49`

```ucode
// 现状（错）
WEEKDAYS[t.wday], t.mday, MONTHS[t.mon], t.year,
```

**根因**：`MONTHS`（`:38`）是 12 元素 0-based 数组，而 ucode `gmtime().mon` 是 1-based（1–12）。

**真机实证**（本轮在 router0 上跑 ucode 实测）：

```
ts=1768435200(Jan) -> mon=1   MONTHS[mon]=Feb    MONTHS[mon-1]=Jan
ts=1797196800(Dec) -> mon=12  MONTHS[mon]=(null) MONTHS[mon-1]=Dec
```

**症状**：HTTP `Last-Modified` 月份错一月；**12 月越界成 `(null)`，产出的头是 `... (null) ...`，格式非法**（严格 UA / 中间代理可能拒绝）。本轮实测的真实响应头：

```
ETag: "1791625474-8539"                       ← 时间戳 = 2026-10-10 Oct
Last-Modified: Sat, 10 Nov 2026 09:44:34 GMT  ← 写成 Nov，错一月
```

**修复**：`MONTHS[t.mon]` → `MONTHS[t.mon - 1]`

**验证方法**：
1. 改后 `python deploy.py --bump`
2. `ssh router0 "curl -s -I 'http://127.0.0.1/luci-static/round/cascade.css' | grep -i last-modified"`
3. 比对 `Last-Modified` 的月份与当天真实月份是否一致（`date`）
4. 边界：构造 12 月的时间戳验证不再产出 `(null)`。可直接在路由器跑：
   `printf '#!/usr/bin/env ucode\nconst M=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];\nconst t=gmtime(1797196800);\nprintf("%%s %%s\\n", M[t.mon], M[t.mon-1]);\n' > /tmp/t.uc && ucode /tmp/t.uc; rm /tmp/t.uc`
   （注意：ucode 不支持 `for...of`，用索引循环）

---

### FIX-2（真 bug，中）缺 CBI 页签错误计数徽章

**文件**：`htdocs/luci-static/round/cascade.css`，插入点建议紧接 `[data-tab-active="true"]` 块之后（约 `:751`，tabmenu/tab 段末尾 `.cbi-section-node-tabbed` 之前）

**上游参考**：`luci-openwrt-25.12/themes/luci-theme-bootstrap/htdocs/luci-static/bootstrap/cascade.css:1282`

```css
.cbi-tab-disabled[data-errors]::after {
	content: attr(data-errors);
	background: #c43c35;
	color: #fff;
	height: 16px;
	min-width: 16px;
	border-radius: 8px;
	text-align: center;
	margin: 0 5px 0 0;
	padding: 3px 2px 1px 2px;
	display: inline-flex;
	/* 官方还有 align-items/justify-content:center，需一并抄全 */
}
```

**产出证明**（该 class 在当前 LuCI 仍会被产出，非废弃）：
- `luci-base/htdocs/luci-static/resources/ui.js:4709` — 非活动页签发 `class: 'cbi-tab-disabled'`
- `ui.js:4854` — 该页有校验错误时 `tab.setAttribute('data-errors', n_errors)`
- `ui.js:4859` — 同时设 `data-tooltip`

**症状**：非当前页签存在校验错误时，**红色 N 徽章完全不显示**，用户看不到「别的页签还有 N 个字段填错」。

**验证方法**：
1. 打开一个 tabbed 表单页（如 `/cgi-bin/luci/admin/network/network` 接口页）
2. 在**非当前**页签里制造一个校验失败（例如必填项留空 / IP 填非法值）
3. 切到别的页签，观察错误页签旁是否出现红色数字徽章
4. 修复后应显示红底白字数字

**注意**：抄规则时把官方的 `align-items: center; justify-content: center;` 一起抄，否则数字不居中。

---

### FIX-3（真，中）modal 内 pre 缺折行

**文件**：`htdocs/luci-static/round/cascade.css`，插入点紧接 `.modal > .cbi-progressbar` 块之后（约 `:1345`）

**上游参考**：`bootstrap/cascade.css:1421`

```css
.modal > pre,
.modal > textarea {
	white-space: pre-wrap;
	overflow: auto;
	width: 100%;
}
```

**产出证明**：`luci-mod-system/.../flash.js:121` 在 `ui.showModal` 里 `E('pre', {}, [ res.stdout ])`（备份文件列表）；`sshkeys.js:207`、`repokeys.js:70` 同型。

**症状（修正工单措辞）**：round 的 `pre`（`cascade.css:190`）**已有 `overflow: auto`，不会溢出弹窗**——工单说的「溢流」不准确。真缺的是 `white-space: pre-wrap`：长行**出现横向滚动条而非自动折行**。属观感/可用性问题，非布局破坏。

**验证方法**：
1. `/cgi-bin/luci/admin/system/flash` → 上传一个备份 tar（Restore backup）
2. 或制造一个 stdout 很长的 pre 弹窗
3. 观察长行是折行还是横向滚动条

---

### LOW 项（酌情，非必须）

以下属实但轻微，是否修由你定。均**不**影响可用性。

| 项 | 现状 | 上游 | 备注 |
|---|---|---|---|
| `.cbi-dropdown:not(.btn):not(.cbi-button)` 缺 `min-width: 210px` | round 给了 `width:100%`，无 min-width | bootstrap:611 | round 有 max-width:420px，min-width 可加可不加 |
| `.network-status-table .ifacebox-body > span` / `> div` 子规则缺失 | round 只有 `.ifacebadge` 层（`:2103-2114`） | bootstrap:2250/2255 | 网络状态表格内层 flex 布局 |
| `.cbi-title-ref::after` 缺 `content: "➙"` | round `:1863` 只有 `color` | bootstrap:1799 | 交叉引用箭头不显示 |
| sysauth 用了 dispatcher 已不提供的变量 | `ucode/template/themes/round/sysauth.ut` 引用 `auth_fields`/`auth_html`/`auth_assets`/`auth_message`/`auth_plugin` | `dispatcher.uc:948` 只传 `{ duser, fuser }` | ucode 模板引用未定义变量**静默为 null**，登录页仍正常，仅扩展字段永不渲染。bootstrap sysauth 也只用 duser/fuser |
| mobile.css 缺 `.col-N` | round mobile.css 无 col-* | bootstrap/mobile.css:59+ | 表格折叠时的列宽分配 |
| 缺分页响应式 / iOS 16px 字号 | — | bootstrap | 移动端观感 |

---

## 已证伪的误报（务必别照做）

### 危险误报：JS-F1「`resource_version` 未设置」

工单建议在 `footer.ut` 的 `L.require('menu-round')` 前设 `L.env.resource_version`。**照做有害**：

- 我在 router0 上抓真实 HTML 实测：`luci.js?v=26.236.50544~cb5d434-1791625583` —— 版本号**存在**
- 链条：base `ucode/template/header.ut:10`（round 继承）输出带版本 src → `luci.js:2256` 从 src 正则解析出 `resource_version` → `luci.js:2473` 给 `L.require()` 拼 `?v=`
- 若按工单改，`menu-round.js` 的请求会丢掉版本 query，落进 `round-cache.uc` 的 `immutable max-age=1y` 缓存里**永久无法失效**

### 误报：JS-F4「ACL 未授权 dashboard 依赖」

- dashboard 的 5 个 `rpc.declare` 全部在 `root/usr/share/rpcd/acl.d/luci-theme-round.json` 里逐个授权
- 对 `network` 模块的调用（`dashboard.js:584/682/687/711`）都由 `L.resolveDefault` 包裹，是刻意的降级容错
- 结论：无缺陷

---

## 审计已确认无问题的部分（勿重复排查）

- footer 正确闭合 header 打开的 4 个 div；`#indicators`/`#maincontent`/`#tabmenu`/`#view`/`.container` 齐备；round 有意不用 `#topmenu`
- `round-cache.uc` 有 `realpath` 校验防目录穿越
- `ui.menu.load`/`getChildren`/`createHandlerFn`/`showIndicator`/`instantiateView`/`L.resolveDefault`/`E()`/`_`/`L.env.requestpath`/`dispatchpath` 等 API 在 25.12 均存在且签名一致
- 6 项历史修复（`10809f9`/`587c577`/`fad3606`/`944d516`/`7a4c34c`/`449dcd8`）无回归
- `.modal > *` 那类 blanket 规则已逐条排查，除已修的进度条外暂无同类塌陷风险

## 审计工单原文（供复验）

- `D:/Users/NULL/orders/order_css_audit.md`（CSS 审计工单）
- `D:/Users/NULL/orders/order_js_audit.md`（JS 契约审计工单）
- `D:/Users/NULL/orders/out_css.json` / `out_js.json`（原始输出，注意编码已损坏，正文另存 `css_report.txt`）

## 建议流程

1. 先修 FIX-1（一行，有时效——12 月即失效）
2. 再修 FIX-2、FIX-3（CSS，各几行）
3. 改动合计约 20 行，**低于 300 行阈值，可直接 Edit**，无需派工单
4. `python deploy.py --bump` 部署，按各条「验证方法」实测
5. LOW 项按需
6. 完成后 commit + push（长期授权，无需再确认）
