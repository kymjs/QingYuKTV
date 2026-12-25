# QQ 音乐加密文件解密能力 —— 方案设计与接口设计

状态：**已实现并通过端到端验证**（2026-12-24）
日期：2026-12-24
参考仓库：`qmunlock/`（独立仓库，MIT，Rust + Tauri 桌面端 + Python 核心库）

> **实现说明**：本项目不依赖 `qmunlock/` 目录运行——解密核心已按其 Rust 实现逐条移植成
> 独立的 Node 模块放在 `app/docker/server/qqm/` 下，`qmunlock/` 整个目录删除后功能不受影响。
> 移植过程中有三处与原设计不同，见 §0.3。

---

## 0. 落地情况

### 0.1 新增文件

| 文件 | 职责 |
| --- | --- |
| `app/docker/server/qqm/qmc2.js` | 解密核心：TEA 块、TC-TEA、EncV2 剥壳、密钥派生、Map-XOR、分段 RC4、格式识别 |
| `app/docker/server/qqm/footer.js` | musicex footer 解析（MID / 资源文件名 / 音频长度） |
| `app/docker/server/qqm/files.js` | 单文件解密（不依赖数据库，便于单测） |
| `app/docker/server/qqm/ekey.js` | GetEVkey 客户端（批量换 ekey + 错误分类） |
| `app/docker/server/qqm/metadata.js` | 按 MID 批量查歌名/歌手/专辑/时长 |
| `app/docker/server/qqm/credentials.js` | authst / uin / 粘贴 ekey 的存取与过期判断 |
| `app/docker/server/qqm/store.js` | 解密产物目录管理（`/data/qqm/decrypted`） |
| `app/docker/server/qqm/decryptor.js` | 编排：登记 → 换 ekey → 解密 → 查元数据 → 入库 |
| `tests/qqm.test.js` | 20 个单元测试 |
| `tests/tools/make-sample.js` | 合成加密样本（回归测试用） |
| `tests/tools/e2e-check.js` | 端到端验收脚本 |
| `tests/tools/check-admin-ui.js` | 后台页面 JS 语法 + 路由对照检查 |

### 0.2 改动的现有文件

| 文件 | 改动 |
| --- | --- |
| `server/db.js` | 新增 `qqm_files` / `qqm_ekeys` 表；`songs` 新增 `source` / `source_mid` / `play_path`（幂等迁移） |
| `server/scanner.js` | 白名单加入 `.mgg/.mflac/.mmp4`；加密文件走独立分支；清理阶段顺带清理失效台账 |
| `server/hlsgen.js` | 转码源文件改为 `song.play_path \|\| song.filepath` |
| `server/index.js` | 新增 `/api/admin/qqm/*` 路由组；`/stream/:id` 兼容解密产物 |
| `web/admin/index.html` | 新增「🎵 QQ音乐解密」面板 |

### 0.3 与原设计的差异

1. **多拆了一个 `qqm/files.js`**：把"单文件解密"从 `decryptor.js` 里独立出来，
   这样它不依赖 `better-sqlite3`，可以在没有原生模块的环境里直接做单元测试。
2. **EncV2 分支改成逐层容错**：EncV2 的两层 TEA 嵌套结构无法凭构造数据还原
   （需要真实 QQ 音乐返回的样本才能验证），因此任何一层剥壳失败都退化为
   "按当前字节继续"，最坏结果是密钥不对（报"ekey 与文件不匹配"）而不是整个功能报错。
   同时内层 base64 解码改成宽松模式（与参考实现里 Python 版的行为一致）。
3. **多了两个维护接口**：`POST /api/admin/qqm/cleanup`（清理孤儿解密产物）与
   扫描时自动清理"源文件已不存在"的台账行。
4. **解密产物原地替换原加密文件**（用户 2026-12-24 追加要求）：解密产物写回
   **源文件同目录、同文件名**，只把扩展名换成真实容器格式
   （`.mflac`→`.flac` / `.mgg`→`.ogg` / `.mmp4`→`.m4a`），随后删除原加密文件，
   存储路径不变。曲库记录走 **UPDATE**（保住 song id / 播放次数 / 收藏 / 点歌记录）。
   源目录不可写时（音乐库挂成 `:ro`）自动回退到缓存目录 + `play_path`。
   用 `QQM_REPLACE_SOURCE=0` 可保留原加密文件。
5. **新增"复用已有产物"分支**（见 §7.4）：目标位置已经有同名的普通音频、
   且时长与 QQ音乐 接口一致时，直接复用那份文件（保住它的封面与标签），
   不重新解密、不覆盖，并且**不需要 ekey**。
6. **删除原加密文件的时机改到写库之后**：先写台账与曲库，再删源文件。
   顺序反过来的话，一旦写库失败就会出现"源文件没了、库里也没指向任何东西"。
7. **新增"强制重解"时保留内嵌封面**：`force=true` 会绕过复用、真的重新解一遍
   覆盖目标文件。而解密产物本身不带封面（QQ音乐 下载的加密文件里没有），
   直接覆盖会抹掉用户那份封面 —— 现在先把旧封面抠出来、解密完再贴回去
   （音频流 copy，不重编码）。
8. **新增"时长未知就不动"分支**：目标位置已有同名音频、但元数据接口取不到
   时长时，宁可跳过也不覆盖那份可能带封面的产物。
9. **新增"清理解不开的文件"接口** `POST /api/admin/qqm/cleanup-failed`：
   删除本地解不开的加密文件，歌手目录变空一并删除（见 §6.11）。后台面板
   对应按钮「🗑️ 清理解不开的」，执行前先 dryRun 列出清单让用户确认。

### 0.4 附带的小工具

| 工具 | 用途 |
| --- | --- |
| `tests/tools/get-authst.ps1` | 从本机运行中的 QQ音乐 进程内存里提取 `authst`（Windows）。服务端读不到本机登录态，`authst` 过期后用它取新的贴进后台 |
| `tests/tools/make-sample.js` | 合成一个带 musicex footer 的加密样本（用于回归测试，不需要真实音乐文件） |
| `tests/tools/e2e-check.js` | 端到端验收脚本（扫描→解密→入库→HLS→扫描不误删） |
| `tests/tools/negative-check.js` | 负向路径验收（无效 authst、缺 ekey） |
| `tests/tools/check-admin-ui.js` | 后台页面内联 JS 语法检查 + 前后端路由对照 |


---

## 1. 目标与范围

让 junyao-ktv 具备「识别 QQ 音乐加密音频（musicex V1：`.mgg` / `.mflac` / `.mmp4`）→ 在服务端解密 → 以普通音频入库并正常点唱」的能力。

**本轮（已确认的决策）**

| 决策项 | 结论 |
| --- | --- |
| 解密运行位置 | 服务端容器内（Node 进程），解密完成后再入曲库 |
| ekey 来源 | authst 优先（服务端自行调 GetEVkey），粘贴 ekey 兜底 |
| 元数据 | 按 mid 调 QQ 音乐接口补全歌名/歌手/专辑/时长 |
| 本轮交付 | 仅方案文档 + 接口设计，代码下一轮实现 |

**明确的范围边界**

- 只支持 **musicex V1**（footer magic `musicex\0`）。旧 QMC 体系（`.qmc*`、`.bkcmp3`、QTag/STag）**不支持**，扫描到时按"不支持的格式"记录并跳过。
- QQ 音乐文件是**单轨纯音频**，KTV 的「原唱/伴唱」切换对它无效。第一版不做特殊标注，前端按现有"单音轨"逻辑自然处理（`hlsgen.js` 已支持纯音频分支）。
- 不做 QQ 音乐本地库回写（`qq_library.rs` 那套把文件挂回客户端曲库的能力是 macOS 专属且与本项目无关）。
- 不做封面抓取/歌词写入（可选增强，见 §11）。

---

## 2. 现状盘点（已核实）

### 2.1 qmunlock 仓库中可复用的资产

| 资产 | 位置 | 可复用性 |
| --- | --- | --- |
| QMC2 解密算法 | `qmunlock/qmc2.py`、`desktop/src-tauri/src/core/qmc2.rs` | **直接移植**。Rust 版是流式（offset 感知）实现，适合逐块解密大文件 |
| musicex footer 解析 | `qmunlock/footer.py`、`core/footer.rs` | **直接移植**。Rust 版按固定偏移读（`0x0C` mid / `0x48` filename），比 Python 版的正则更严谨 |
| ekey API 客户端 | `qmunlock/ekey.py`、`core/ekey.rs` | **直接移植**（协议、payload 结构照抄） |
| 元数据匹配 | `core/qq_library.rs`（仅 macOS 库回写） | 不可复用；元数据查询改用 §2.3 实测的公开接口 |
| 凭据读取 | `core/credentials.rs` | **不可移植到服务端**：macOS 读 plist / Windows 扫进程内存，都要求服务端与 QQ 音乐客户端同机。服务端改为「人工录入 authst」 |
| 桌面端 Tauri UI | `desktop/` | 不复用；UI 在本项目 `web/admin` 内另做 |

### 2.2 junyao-ktv 现状

- 服务端：Node 20 + Express，`app/docker/server/`，跑在 Docker（`node:20-bookworm-slim`，已装 `python3`/`ffmpeg`/VAAPI）。
- 曲库扫描：`scanner.js` → `listFilesRecursive()` 递归扫 `/mv`，`AUDIO_EXT` 白名单**明确不含** `.mgg/.mflac`（`scanner.js:16` 注释里写了"无法被标准解码器读取，扫描时直接跳过"）。
- 入库：`songs` 表，`filename` 为 **UNIQUE** 键 = 源文件相对 `/mv` 的路径；`filepath` = 绝对路径。
- 播放：`hlsgen.js` → ffmpeg 转 HLS。`writeMasterPlaylist()` 已有 `hasVideo=false` 的纯音频分支（`hlsgen.js:306`），解密出的单曲可直接走这条路径。
- 管理端：`web/admin/index.html`（单文件），已有登录/改密/编辑/删除/扫描按钮，走 `requireAdminAuth`。
- 容器配置：`docker-compose.yml` 挂载 `./data:/data`、`./mv:/mv`、`C:/Users/kymjs/Music:/mv/music:ro`。

### 2.3 今日实测的接口事实（本机实测，可直接依赖）

**① 按 mid 批量查曲名/歌手/专辑/时长 —— 可用**

```
GET https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=<mid1,mid2,...>&format=json
Referer: https://y.qq.com/     User-Agent: Mozilla/5.0 QQMusic/20
```
实测 `songmid=0039MnYb0qxYhV,004Fs2FP1EvZYc` 返回 `code=0`、`data` 数组 2 条：

| 字段 | 位置 | 实测值 |
| --- | --- | --- |
| 歌名 | `data[i].name` | 晴天 |
| 歌手 | `data[i].singer[0].name` | 周杰伦 |
| 专辑 | `data[i].album.name` | 叶惠美 |
| 时长(秒) | `data[i].interval` | 269 |

**逗号分隔支持批量**（一次请求拿几十首），可按 50 个 mid 一批切分。

**② 取 ekey —— 接口可达，凭据有效时才返回 ekey**

```
POST https://u.y.qq.com/cgi-bin/musicu.fcg
{"comm":{"authst":"<authst>","ct":"19","cv":"1859","uin":"<uin>","tmeLoginType":"3"},
 "req_1":{"module":"music.vkey.GetEVkey","method":"CgiGetEVkey",
   "param":{"filename":["<资源文件名>"],"guid":"10000","songmid":["<mid>"],
            "songtype":[1],"uin":"<uin>","loginflag":1,"platform":"27","ctx":1}}}
```
无 authst 实测：`top code=0`、`req_1.code=0`、`retcode=0`，但 `midurlinfo[0].ekey` 为空 —— 说明**必须带有效 authst**，失败时靠 `data.retcode` / `midurlinfo[0].errcode` 区分。

关键约束（来自 qmunlock 已验证的结论，务必照抄）：
- `filename` **必须带扩展名**且与 footer 里的一致（如 `O4M0001oKbZM0vSt49.mgg`），否则 ekey 为空；
- `songtype` 必须是 `[1]`；
- `filename` / `songmid` **都是数组 → 支持一次请求多首歌**，一次换一批 ekey；
- `platform`：20=macOS / 27=Windows。服务端在 Linux 上解密，但 ekey 对应的是**下载源客户端**的资源，故 `platform` 应跟随下载客户端，默认 `27`（可在配置里改）。

---

## 3. 总体架构

```
                       ┌──────────────────────────────────────────┐
   QQ 音乐客户端(Win)   │  junyao-ktv 服务端 (Docker 容器)          │
   ┌──────────────┐     │                                          │
   │ 登录态        │     │  scanner.js ── 发现 .mgg/.mflac/.mmp4    │
   │ (uin/authst) │     │        │                                 │
   └──────┬───────┘     │        ▼                                 │
          │ 人工录入     │  qqm/footer.js   解析 mid / 资源文件名     │
          ▼             │        │                                 │
   admin 后台填 uin+authst        ▼                                 │
          │             │  qqm/ekey.js ──批量──► u.y.qq.com        │
          └────────────►│  (authst 优先 / 粘贴 ekey 兜底)          │
                        │        │                                 │
                        │        ▼                                 │
                        │  qqm/qmc2.js  解密(流式)                 │
                        │        │                                 │
                        │        ▼                                 │
                        │  /data/qqm/decrypted/<mid>.<ext>        │
                        │        │                                 │
                        │        ▼                                 │
                        │  qqm/metadata.js ──批量──► c.y.qq.com   │
                        │   (歌名/歌手/专辑/时长)                  │
                        │        │                                 │
                        │        ▼                                 │
                        │  songs 表入库(play_path = 解密产物)      │
                        │        │                                 │
                        │        ▼                                 │
                        │  hlsgen.js  现有 HLS 流程（无需改动逻辑） │
                        └──────────────────────────────────────────┘
```

**关键设计原则**：解密发生在**入库之前**，入库之后的曲库和播放链路看到的全是普通音频文件，因此 `hlsgen.js`、点歌、队列、收藏、历史等现有逻辑**一行都不用改**（只需把输入路径从 `filepath` 换成 `play_path || filepath`）。

---

## 4. 模块划分与文件清单

全部新建文件放在 `app/docker/server/qqm/`：

| 文件 | 职责 | 预估行数 |
| --- | --- | --- |
| `qqm/footer.js` | 解析 musicex footer：footer 长度、`song_mid`、`res_filename`、音频真实长度 | ~90 |
| `qqm/qmc2.js` | 解密核心（纯函数，无 I/O）：TEA 块解密、TC-TEA 解密、EncV2 剥壳、`deriveKey`、`mapDecrypt`、`rc4Decrypt`、`detectFormat` | ~260 |
| `qqm/ekey.js` | GetEVkey 客户端：批量取 ekey、错误归类（凭据过期/无权限/接口异常） | ~130 |
| `qqm/metadata.js` | 按 mid 批量查曲名/歌手/专辑/时长（`fcg_play_single_song.fcg`） | ~90 |
| `qqm/credentials.js` | authst / uin / 粘贴 ekey 的存取与过期判断（`settings` 表 + `qqm_ekeys` 表）；自动提取的接入点 | ~230 |
| `qqm/authst.js` | 本机 QQ音乐 客户端登录态自动提取的跨平台包装层（调用脚本、解析输出、缓存） | ~170 |
| `qqm/win-authst.ps1` | 只读扫描 QQMusic 进程内存，取出 `{"comm":{"authst":…,"uin":…}}` 里的字段 | ~200 |
| `qqm/decryptor.js` | 编排：发现加密文件 → 解析 footer → 取 ekey → 解密落盘 → 查元数据 → 入库 | ~900 |
| `qqm/store.js` | 解密产物缓存管理：`/data/qqm/decrypted` 目录管理、失效判定、清理 | ~110 |

改动现有文件：

| 文件 | 改动 |
| --- | --- |
| `server/db.js` | 新增 `qqm_files` 表；`songs` 表新增 `source` / `source_mid` / `play_path` 三列（含幂等迁移） |
| `server/scanner.js` | 白名单加入 `.mgg/.mflac/.mmp4`；识别到加密文件时走 qqm 解密流程；清理逻辑需保留"源文件仍在但已解密"的曲目 |
| `server/hlsgen.js` | 输入路径改为 `song.play_path \|\| song.filepath`（3 处引用） |
| `server/index.js` | 新增 `/api/admin/qqm/*` 路由组（全部挂 `requireAdminAuth`） |
| `web/admin/index.html` | 新增「QQ 音乐」管理面板（凭据、扫描、解密进度、文件清单） |
| `Dockerfile` | **无需改动**（纯 Node 实现，不引入 Python 依赖） |

---

## 5. 数据模型

### 5.1 `songs` 表新增列（幂等迁移，参照 `db.js` 现有 `audio_tracks` 迁移写法）

```sql
ALTER TABLE songs ADD COLUMN source      TEXT DEFAULT 'local';   -- 'local' | 'qqm'
ALTER TABLE songs ADD COLUMN source_mid  TEXT;                    -- QQ 音乐曲目 MID
ALTER TABLE songs ADD COLUMN play_path   TEXT;                    -- 实际用于播放的文件（解密产物）
```

**为什么不让 `filepath` 直接指向解密产物**：`scanner.js` 的清理阶段用「`filename`（相对 `/mv` 的路径）是否还在扫描结果里」判断曲目是否该删。如果 `filename` 改成指向 `/data/qqm/...` 的解密产物，每次扫描都会把它当成"文件已丢失"删掉。因此：

- `filename` **保持不变** = 加密源文件相对 `/mv` 的路径（继续参与去重与清理判断）；
- `filepath` **保持不变** = 加密源文件绝对路径；
- `play_path` = 解密产物绝对路径，播放时优先使用。

### 5.2 新增 `qqm_files` 表（加密文件台账）

```sql
CREATE TABLE IF NOT EXISTS qqm_files (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rel_path     TEXT UNIQUE NOT NULL,   -- 相对 /mv 的路径
  abs_path     TEXT NOT NULL,
  size         INTEGER,
  mtime        INTEGER,
  mid          TEXT,                   -- footer 解析出的 song_mid
  res_filename TEXT,                   -- footer 解析出的资源文件名（换 ekey 用）
  audio_len    INTEGER,                -- 去掉 footer 后的音频密文长度
  src_format   TEXT,                   -- mgg | mflac | mmp4
  status       TEXT NOT NULL DEFAULT 'pending',
               -- pending | no_ekey | decrypting | decrypted | failed | unsupported
  ekey_source  TEXT,                   -- authst | pasted
  out_path     TEXT,                   -- 解密产物路径
  out_format   TEXT,                   -- ogg | flac | m4a | mp3
  error        TEXT,
  updated_at   DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

### 5.3 `settings` 表新增键

| key | 含义 | 备注 |
| --- | --- | --- |
| `qqm_uin` | QQ 号 | 明文，非高敏感 |
| `qqm_authst` | 登录令牌 | **敏感**，见 §9 |
| `qqm_authst_at` | 录入时间戳 | 用于判断是否超过 ~22h 有效期 |
| `qqm_platform` | GetEVkey 的 platform | 默认 `27` |
| `qqm_persist_ekey` | 粘贴的 ekey 是否落库 | 默认 `1` |

### 5.4 新增 `qqm_ekeys` 表（粘贴 ekey 的存放）

```sql
CREATE TABLE IF NOT EXISTS qqm_ekeys (
  mid          TEXT NOT NULL,
  res_filename TEXT NOT NULL,
  ekey         TEXT NOT NULL,
  added_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (mid, res_filename)
);
```

ekey 与资源文件名一一对应（`GetEVkey` 的 `filename` 入参就是资源文件名），所以主键用 `(mid, res_filename)`。

---

## 6. 接口设计

全部挂在 `/api/admin/qqm/*`，**统一带 `requireAdminAuth`**（沿用 `index.js` 现有中间件）。响应统一 `{ ok: true, ... }` 或 `{ ok: false, error: "中文原因" }`。

### 6.1 `GET /api/admin/qqm/status`

查看整体状态与凭据情况。

```jsonc
{
  "ok": true,
  "credentials": {
    "hasUin": true,
    "hasAuthst": true,
    "savedAt": 1766000000000,
    "ageHours": 3.2,
    "expired": false,          // ageHours > 22 视为疑似过期
    "persistEkey": true
  },
  "pastedEkeyCount": 12,
  "counts": { "pending": 5, "decrypted": 120, "failed": 1, "unsupported": 0 },
  "encryptedInLibrary": 6,     // /mv 下发现的加密文件总数
  "decryptedInLibrary": 118,   // 已入库的 QQ 音乐曲目数
  "lastJob": { "id": 7, "state": "done", "ok": 20, "fail": 1 }
}
```

### 6.2 `POST /api/admin/qqm/credentials`

保存 `uin` + `authst`（authst 优先路线）。

请求：
```jsonc
{ "uin": "10000", "authst": "xxxxxxxx", "platform": "27", "persistEkey": true }
```
响应：
```jsonc
{ "ok": true, "data": { "savedAt": 1766000000000, "expired": false } }
```
错误：`{ "ok": false, "error": "authst 不能为空" }` / `"uin 不能为空"`。

> 也支持 `authst` 为空时只更新 `uin`（部分更新）。

### 6.3 `POST /api/admin/qqm/credentials/test`

不落库地试一次凭据（用一首已知 mid 试调 GetEVkey）。

请求：
```jsonc
{ "uin": "10000", "authst": "xxxxxxxx", "mid": "0039MnYb0qxYhV", "resFilename": "O4M0001oKbZM0vSt49.mgg" }
```
响应：
```jsonc
{ "ok": true, "data": { "ekey": "…（截断展示前 12 位）…", "length": 336 } }
```
失败分类（`error` 文案）：
- `authst 已失效或无权限：请重新登录 QQ 音乐后重新录入（retcode=405）`
- `网络不可达：无法连接 u.y.qq.com`
- `该曲目未返回 ekey：可能是 VIP 权限不足或资源已下架`

### 6.4 `DELETE /api/admin/qqm/credentials`

清除 `uin` / `authst`（粘贴的 ekey 可选一并清除 `{ "clearEkeys": true }`）。

### 6.5 `POST /api/admin/qqm/ekeys`

粘贴 ekey 兜底。支持一次粘贴多行，每行两种格式：

```
0039MnYb0qxYhV=O4M0001oKbZM0vSt49.mgg=QQMusic EncV2,Key:xxxxx...
O4M0001oKbZM0vSt49.mgg=QQMusic EncV2,Key:xxxxx...
```

请求：
```jsonc
{ "lines": ["0039MnYb0qxYhV|O4M0001oKbZM0vSt49.mgg|ekey1", "…"] }
```
（也接受 `|`、`=`、Tab 分隔；解析时按「第一个是 mid、中间是资源名、剩下是 ekey」智能切分。）

响应：
```jsonc
{ "ok": true, "data": { "saved": 12, "skipped": 1, "errors": ["第 3 行格式无法识别"] } }
```

### 6.6 `GET /api/admin/qqm/files`

加密文件清单（分页）。

请求参数：`?status=pending&page=1&size=50&search=晴天`

响应：
```jsonc
{
  "ok": true,
  "data": {
    "total": 126,
    "items": [
      {
        "id": 12,
        "relPath": "qqm/O4M0001oKbZM0vSt49.mgg",
        "size": 7340032,
        "mid": "0039MnYb0qxYhV",
        "resFilename": "O4M0001oKbZM0vSt49.mgg",
        "srcFormat": "mgg",
        "status": "pending",
        "ekeySource": null,
        "outPath": null,
        "error": null
      }
    ]
  }
}
```

### 6.7 `POST /api/admin/qqm/scan`

扫描 `/mv` 找加密文件，登记到 `qqm_files`（**不解密**）。

请求：`{ "rescan": false }`（`rescan=true` 时重新读 footer，覆盖已登记项）

响应：
```jsonc
{ "ok": true, "data": { "found": 6, "registered": 4, "updated": 2, "unsupported": 0 } }
```

### 6.8 `POST /api/admin/qqm/decrypt`

批量解密并入库（**后台异步**，立即返回 job id）。

请求：
```jsonc
{ "ids": [12, 13], "force": false }   // 不传 ids = 处理全部 pending
```
- `force=true`：忽略已有解密产物，强制重解。

响应：
```jsonc
{ "ok": true, "data": { "jobId": 8, "queued": 2 } }
```

### 6.9 `GET /api/admin/qqm/jobs/:id`

进度查询（前端轮询，1~2s 一次）。

响应：
```jsonc
{
  "ok": true,
  "data": {
    "id": 8, "state": "running",   // queued | running | done | failed
    "total": 2, "done": 1, "failed": 0,
    "current": "O4M0001oKbZM0vSt49.mgg",
    "errors": [{ "id": 13, "file": "…", "error": "未获取到 ekey" }]
  }
}
```

### 6.10 `GET /api/admin/qqm/decrypted`

已解密入库的 QQ 音乐曲目列表（便于在后台核对/清理）。

响应：`{ ok: true, data: { total, items: [{ songId, title, artist, album, duration, mid, outPath, outFormat }] } }`

### 6.11 `POST /api/admin/qqm/cleanup-failed`

清理**本地解不开**的加密文件；文件删掉后，如果歌手目录变空，该目录一并删除
（再往上的空父目录也会清掉，一直清到曲库根目录为止，但不会删曲库根本身）。

请求体：`{ "dryRun": true }` 只列清单不做任何改动；`{"dryRun": false}`（或省略）真正执行。

响应：

```json
{
  "ok": true,
  "data": {
    "dryRun": false,
    "removedCount": 3,
    "removedDirsCount": 0,
    "removed": [{ "rel": "music/…/春泥.mflac", "abs": "…", "size": 27925799, "error": "…" }],
    "removedDirs": [],
    "skipped": [{ "rel": "…", "reason": "已有对应的已解密音频，可走替换流程，不删" }]
  }
}
```

**判定必须同时满足三个条件**才算"解不开"（`decryptor.cleanupUndecryptable`）：

| # | 条件 | 不满足时会怎样 |
| --- | --- | --- |
| 1 | 台账状态是 `failed` / `unsupported` | 不是 → 不处理 |
| 2 | 文件本身**仍是 musicex 加密格式**（footer magic 还在） | 不是 → 跳过。台账里有些历史行指向的是**已解密好的普通音频**，删了就是删了好歌 |
| 3 | 目标位置**没有**对应的已解密普通音频 | 有 → 跳过。加密源留着，走"替换"流程即可，不该在这里删 |

删除动作的顺序也是刻意的：**先清曲库残留记录**（连带 `queue`/`history`/`favorites`
的悬空引用），**再删文件**，最后删台账行。反过来的话会留下指向空路径的记录。

---

## 7. 核心流程

### 7.1 批量解密入库（`decryptor.decryptBatch`）

```
for each 待处理文件 f:
  1. footer = parseFooter(f)            → { mid, resFilename, audioLen }
     └─ footer magic 非 musicex → status='unsupported'，跳过
  2. ekey = 凭据解析顺序：
       a. qqm_ekeys 表里命中 (mid, resFilename) → ekeySource='pasted'
       b. 否则若已配置 authst → 调 GetEVkey（批量攒够 N 首或单首）→ ekeySource='authst'
          └─ 批量优化：先收集本批全部 (mid, resFilename)，一次 GetEVkey 请求换回全部 ekey
       c. 都没有 → status='no_ekey'，记录「缺少 ekey」，继续下一首
  3. key = deriveKey(ekey)                → 16B/长 key
  4. 流式解密：读 footer.audioLen 字节，分块解密并写入
       /data/qqm/decrypted/<mid>.<ext>
     ├─ key.length > 300 → 分段 RC4
     └─ 否则              → Map-XOR
     写完后用 detectFormat(首块) 定扩展名（ogg/flac/m4a/mp3），bin 视为失败
  5. 元数据：把本批所有 mid 合并成 50 个一批 → fcg_play_single_song.fcg
     → { title, artist, album, duration }；查不到 → 回退用源文件名（并标记）
  6. 入库 songs：title=歌名, artist=歌手, filename=加密源相对路径,
     filepath=加密源绝对路径, play_path=解密产物, source='qqm',
     source_mid=mid, duration=时长, audio_tracks=1
     INSERT ... ON CONFLICT(filename) DO UPDATE（重扫时更新 play_path/元数据）
```

### 7.2 扫描阶段与现有 `scanLibrary()` 的衔接

现有 `scanner.js` 的流程是「列出文件 → 探测音轨 → 入库 → 清理缺失」。加密文件无法用 ffprobe 探测，必须插到入库之前。改造后的顺序：

```
listFilesRecursive(MV_DIR)  →  白名单含 .mgg/.mflac/.mmp4
  ↓ 按扩展名分流
普通媒体 → 原有流程（probeAudioTracks + insert）
加密文件 → qqm 流程（登记 qqm_files；已解密则用 play_path 探测 + 入库；未解密则跳过，等解密任务）
  ↓
清理阶段（原有）
  ⚠ 关键：曲目若已解密，其 filename（加密源相对路径）仍应出现在 files 列表里，
    因此清理逻辑天然不会误删 —— 这是 §5.1 坚持让 filename 指向源文件的原因。
```

**解密完成的歌曲如何进入曲库**：解密任务完成后，除了写 `qqm_files`，还要把该曲目 upsert 进 `songs`（否则用户点了歌但列表里没有）。这由 `decryptor` 在步骤 6 完成，不依赖再次扫描。

### 7.3 播放链路改动

`hlsgen.js` 中所有 `song.filepath` 的使用点改为 `song.play_path || song.filepath`：
- `buildHLS()` 的 `hasRealVideoStream(filepath)` → 用解密产物（解密产物是纯音频，返回 false → 走纯音频分支，符合预期）；
- `buildVideoRendition` / `buildAudioRendition` 的 `-i filepath` → 解密产物；
- `isFresh(id, srcPath)` 的 mtime 比较 → 用解密产物（源文件 mtime 不变、产物变新时才不重转）。

### 7.4 "复用已有产物"与原地替换的实际流程

用户可能已经用别的工具（或者本功能之前的版本）把同一首歌解密过一次了 —— 那种
文件往往还带着封面和标签。**直接复用比覆盖它更好**，而且复用这条路径还带来一个
很实际的好处：它不需要 ekey。

因此解密任务里的顺序被调整为：

```
1. 查元数据（公开接口，不需要登录态）
2. 对每个仍然是加密格式的文件：
   a. 算出"目标文件名"（同目录同 stem，扩展名按 .mflac→.flac / .mgg→.ogg / .mmp4→.m4a）
   b. 目标已存在？
      ├─ 是，且 ffprobe 时长与接口时长相差 < 3s  → **复用**：
      │     写台账 → 写曲库（UPDATE，保住 song id）→ 删加密源 → 完成
      │     （全程不需要 ekey，authst 过期也能做）
      ├─ 是，但取不到时长（元数据接口挂了）→ **跳过**，什么都不动
      │     （宁可不动，也绝不覆盖那份可能带封面的产物）
      └─ 否 → 走正常解密
3. 正常解密：换 ekey → 派生密钥 → 流式解密到临时文件 → 改名到目标路径
4. 写台账 → 写曲库（UPDATE）→ **最后**删加密源文件
```

两个关键细节：

- **复用判定放在换 ekey 之前**。`authst` 只有约 22 小时有效期，过期后换不到
  ekey；但"已有产物 + 时长对得上"这个判断只需要公开的元数据接口。放在之前，
  就能保证凭据过期时这批文件依然能被替换成普通音频。
- **删源文件放在写库之后**。反过来做的话，一旦写库抛错，就会出现"加密源已经
  没了、曲库里也没有任何记录指向它"的空窗 —— 歌直接消失。

曲库侧的两种情况（`upsertSong`）：

| 情况 | 处理 | song id |
| --- | --- | --- |
| 曲库里已有目标文件（`.flac`）的记录 | UPDATE 那一条，补上 `source='qqm'` / `source_mid` / `duration` | **保住**（播放次数、收藏、点歌记录都不丢） |
| 曲库里只有加密源（`.mflac`）的记录 | UPDATE 那一行，把 `filename` 改成新文件名 | **保住** |
| 曲库里两条都没有 | INSERT 新行 | 新建 |

> 早期实现里"目标已存在"是 `DELETE` 旧行再 `INSERT` 新行，会让 song id 变化、
> 收藏与播放次数丢失；现已修正。

---

## 8. 算法移植规格（qmc2.js）

以 `qmunlock/desktop/src-tauri/src/core/qmc2.rs` 为蓝本（流式版），**逐条对齐以下要点**，任何一条写错都会导致"能解出文件但音频损坏/FFmpeg 报错"：

### 8.1 常量

```js
const SIMPLE_KEY = [0x69,0x56,0x46,0x38,0x2B,0x20,0x15,0x0B];
const V2_PREFIX  = 'QQMusic EncV2,Key:';
const V2_KEY_1   = '386ZJY!@#*$%^&)(';   // 16 字节
const V2_KEY_2   = '**#!(#$%&^a1cZ,T';   // 16 字节
```

### 8.2 `deriveKey(ekeyB64)`

1. base64 解码（容忍缺省 padding：`s + '='.repeat((4 - len%4) % 4)`）。
2. 若以 `V2_PREFIX` 开头 → 去掉前缀 → TC-TEA 解密（KEY_1）→ 再 TC-TEA 解密（KEY_2）→ 结果按 UTF-8 取字符串 → 再次 base64 解码。
3. 若长度 < 8 → 报错。
4. 构造 TEA key：`teaKey[2i] = SIMPLE_KEY[i]`，`teaKey[2i+1] = decoded[i]`（i<8）。
5. 尝试 TC-TEA 解密 `decoded[8..]`：
   - 成功 → 最终 key = `decoded[0..8] ++ body`
   - 失败（尾部 7 字节零校验不通过）→ 视为**原始 API key**，直接用 `decoded`

### 8.3 TC-TEA 解密（`tencentTeaDecrypt`）

- 前置校验：长度 ≥ 16 且为 8 的倍数。
- 结构：`[salt(1B)][padLen 隐含在 salt 低 3 位][2B saltLen][7B 零][加密块...]`，首 8 字节是 IV。
- `padding = block[0] & 7`；`outLen = data.length - 10 - padding`。
- 16 轮 TEA，大端 uint32，`sum` 初值 `0xE3779B90`，每轮 `sum -= 0x9E3779B9`。
- **尾部 7 个字节必须解密出全 0**，否则判定"不是 EncV1 体"，用于区分原始 key 与 EncV1（这是识别原始 key 的唯一依据，不能省）。
- 输出长度 > 0 且 `outLen` 不能为负。

### 8.4 Map-XOR（key ≤ 300B）

```js
let off = offset + i;
if (off > 0x7FFF) off %= 0x7FFF;     // 注意：0x7FFF 本身不取模
const index = (off * off + 71214) % key.length;
const shift = ((index & 7) + 4) & 7;
const value = ((key[index] << shift) | (key[index] >> shift)) & 0xff;
buf[i] ^= value;
```
**两个必须照抄的"历史怪癖"**：
- `off > 0x7FFF` 才取模（写成 `off % 0x7FFF` 无条件取模会让第 32767 字节错位，导致 Ogg 页 CRC 失败、FFmpeg 丢音频约 2 秒处开始）；
- `mapL` 不是标准循环移位，而是**同向移位 OR**（`(v<<r)|(v>>r)`，右移量也是 `r`）。

> Python 版 `qmc2.py` 的 `((idx & 7) + 4) % 8` 与 Rust 的 `& 7` 等价，但**取模边界**要按 Rust 版（`>` 而非 `>=`）。

### 8.5 分段 RC4（key > 300B）

- 初始化：标准 KSA（`j = (j + box[i] + key[i%n]) % n`）。
- `hash`：从 1 起，对每个非零 key 字节做 `hash = hash * v (u32 溢出语义)`，若 `next == 0 || next <= hash` 则停止。
- `skip(id) = floor(hash / ((id+1) * seed) * 100) % n`，`seed = key[id % n]`，`seed == 0` 时为 0。**注意这里是浮点运算**，JS 必须用 `Math.floor` 保持与 Rust `(as f64 ... * 100.0) as usize` 一致（截断而非四舍五入）。
- 前 128 字节：逐字节 `buf[i] ^= key[skip(offset+i)]`。
- 其后按 5120 字节分段，每段用 `skip = (offset % 5120) + skip(offset / 5120)` 重新起步做 KSA/PRGA。

### 8.6 `detectFormat`

`OggS`→ogg、`fLaC`→flac、字节 4..8 为 `ftyp`→m4a、`ID3` 或首字节 `0xFF`→mp3、否则 bin（视为失败）。

### 8.7 流式解密

镜像 Rust 的 `decrypt_chunk(buf, key, offset)`：**每块都必须传入该块在整段密文中的全局偏移**，Map-XOR 与 RC4 都对偏移敏感。

---

## 9. 凭据与安全

| 项 | 处理 |
| --- | --- |
| `authst` | 存 `settings` 表（明文 SQLite）。**风险**：容器内 `/data/ktv.db` 被拷贝即泄露登录态。缓解：① 支持"仅本次运行有效"开关（不落库，进程重启即失效）；② 日志中一律脱敏（只打前后 2 位 + 长度）；③ 文档中提示 `/data` 目录的访问权限 |
| `ekey` | 粘贴的 ekey 落 `qqm_ekeys` 表（`persistEkey=false` 时只在内存）。ekey 是**单曲目资源密钥**，敏感度低于 authst，但同样不写日志 |
| 日志 | 禁止输出 authst / ekey 全文；错误信息里不回显凭据 |
| 网络 | 仅访问 `u.y.qq.com`、`c.y.qq.com`。**服务端的请求会带 `authst` 出网**，需在文档中明示 |
| 接口 | 全部 `/api/admin/qqm/*` 必须登录；`credentials/test` 返回的 ekey **只给前 12 位** |
| 溯源 | `qqm_files.ekey_source` 记录每首歌的 ekey 来源，便于排查 |

### 9.1 过期处理策略

- `authst` 约 22h 过期（QQ 客户端自己用 refreshKey 刷新）。
- **本机部署下由服务端自动续期**（见 §9.2）：直接从本机 QQ音乐 客户端进程里读出
  它当前的 authst —— 客户端自己会续期，我们只是搭便车。服务每 30 分钟取一次，
  并且在解密任务开始前也会检查一次。
- 非 Windows 部署（或用户关闭了自动提取）才需要手工录入：到期后 GetEVkey 返回
  空 ekey → 归类为 `凭据过期`，后台提示"请重新登录 QQ 音乐并重新录入 authst"。
- 粘贴的 ekey 同样约 22h 过期；`qqm_ekeys.added_at` 记录时间，超过 22h 标记为"可能已过期"（不自动删，只提示）。

### 9.2 本机自动提取登录态（Windows）

服务从 Docker 容器改成**本机 Node 进程**之后，原先"服务端读不到本机登录态"
这个前提就不成立了 —— QQ音乐 客户端就装在同一台机器上，官方客户端自己能读
自己的登录态（macOS 读 plist / Windows 扫进程内存），服务端完全可以照做。

#### 原理

QQ音乐 客户端每次发请求都会把请求头组装好：

```json
{"comm":{"_channelid":"0","_os_version":"6.2.9200-2",
          "authst":"W_X_63b0aDHal6PM40C8…",
          "ct":"19","cv":"2276","guid":"F704…",
          "tmeLoginType":1,"uin":"1152921504855439482","wid":"7749…"}}
```

这段东西就躺在客户端的进程内存里。把它读出来，就同时拿到了 `authst` **和
`uin`** —— 后者是手工录入时最麻烦的一项（之前只能让用户自己填 QQ 号）。

实现路径：`server/qqm/win-authst.ps1`（PowerShell + `Add-Type` 内联 C#）
枚举 QQMusic 进程 → `OpenProcess(PROCESS_QUERY_INFORMATION|PROCESS_VM_READ)` →
`VirtualQueryEx` 遍历已提交内存区 → `ReadProcessMemory` 读出来做匹配。

**只读**：不注入、不 hook、不改写客户端任何状态，只用 `PROCESS_VM_READ` 把内存
读出来做正则匹配。

#### 两个实测踩到的坑

1. **内存里有多个 authst，不能见着就拿。** 客户端还会保留旧版统计用的 XML 负载
   （`<authst>000154…</authst>`），那个不是登录令牌。必须只认 **JSON 形态**的
   `"authst":"…"`。
2. **JSON 副本是碎片化的，不能靠括号配对解析。** 客户端复用请求缓冲区，很多副本
   的 authst 后面直接跟二进制垃圾而不是请求头的其余部分 —— 括号配对会跑飞，
   匹配到旁边的对象去。改成「按块独立正则抽字段 + 跨块累积」就稳了：
   - `"authst"\s*:\s*"([A-Za-z0-9_\-]{30,})"` → 令牌
   - `"uin"\s*:\s*"(\d{10,})"` → QQ 号（兜底：UTF-16 字符串表里的 `q_q_uin=…`）
   - `ct` / `cv` / `tmeLoginType` / `guid` 同理，取客户端**真正发出去的值**

一次扫描约 0.8 秒。结果缓存 5 分钟，失败结果缓存 60 秒（避免"QQ音乐 没开"时
每次解密任务都空转一遍）。

#### 接入点

| 位置 | 行为 |
| --- | --- |
| `server/qqm/authst.js` | 跨平台包装层：平台判定、调用脚本、解析输出、缓存 |
| `server/qqm/credentials.js` | `refreshFromLocalClient()` / `ensureFreshCredentials()`；开关存 `qqm_auto_authst` |
| `server/qqm/decryptor.js` | 换 ekey 之前先 `ensureFreshCredentials()` —— 凭据过期就现场续上 |
| `server/index.js` | 启动 5 秒后取一次，之后每 30 分钟一次；提供 `POST /api/admin/qqm/credentials/auto`（面板不再暴露手工凭据入口，该接口供脚本/非 Windows 部署使用） |
| `web/admin/index.html` | 解密面板只保留「加密文件与解密」一块（文件统计 / 扫描 / 解密 / 清理 / 列表）；凭据由服务端自动维护，面板只在统计行里显示「登录凭据：可用 / 已过期 / 未提取」 |

非 Windows 平台上 `isSupported()` 返回 false，自动提取不可用，手工录入照旧。

#### 实测结果（2026-12-24，本机）

| 检查项 | 结果 |
| --- | --- |
| 从 QQMusic 进程提取 | ✅ authst（160 字符）、uin `1152921504855439482`、ct 19、cv 2276、tmeLoginType 1、guid 全部取到 |
| 扫描耗时 | 0.8 秒 |
| 用提取到的凭据换 ekey | ✅ 返回 ekey（704 字符） |
| 真实加密文件完整流程 | ✅ 扫描 → 换 ekey → 解密 → 补全「知足 / 五月天 / 256s」→ 入库 → `/stream/:id` 200 |
| 单元测试 | ✅ 新增 4 个用例（含"脚本只读、不含任何写入/注入操作"的断言） |

---

## 10. 失败与降级

| 场景 | 处理 |
| --- | --- |
| 文件不是 musicex（扩展名是 `.mgg` 但内容是普通音频） | `status='unsupported'`；**但**若 ffprobe 能识别，应按普通音频正常入库（与 qmunlock README 的行为一致） |
| 下载未完成（footer 不完整/长度异常） | `status='failed'`，错误"文件不完整，可能仍在下载"；下次扫描自动重试 |
| 无 authst 且无粘贴 ekey | `status='no_ekey'`，在后台文件列表里高亮提示"待提供 ekey"，不阻塞其它文件 |
| authst 过期 | 本机部署下服务端会先自动续期再换 ekey；续不上（QQ音乐 客户端没开/未登录）才整批中断，错误提示"请打开 QQ音乐 客户端并保持登录"；已解密歌曲不受影响 |
| QQ 音乐接口不可达（容器无外网） | 解密失败但**元数据查询也失败** → 曲名回退用源文件名，并标记 `meta_source='filename'` |
| 单首解密失败 | 记录错误，继续下一首（沿用 qmunlock `convert_directory` 的"单条失败不影响整批"原则） |
| 解密产物已存在且源文件未变 | 跳过（幂等），`force=true` 才重解 |
| `.mgg` 解密后格式为 bin | 判为 ekey 不匹配 → `failed`，错误"ekey 与文件不匹配" |

---

## 11. 可选增强（不在本轮范围）

1. **封面**：QQ 音乐专辑封面可用 `https://y.qq.com/music/photo_new/T002R300x300M000{albumMid}.jpg`，落 `/data/covers`。KTV 的 `songs.cover` 字段已存在但当前流程未使用。
2. **歌词**：QQ 音乐歌词接口 + `.lrc` 旁挂，KTV 前端目前不显示歌词，收益低。
3. **解密产物清理**：`/data/qqm/decrypted` 需要一个和 `hlsgen` 类似的按天清理策略（源文件仍在时可重建，源文件已删则连同 `songs` 记录一起清）。
4. **PC 端取钥匙助手**：复用 `qmunlock` 的 Rust `credentials.rs`（Windows 扫进程内存）做一个小 CLI，自动给服务端续 authst —— 消除"22 小时手工重贴"的痛点。这是本方案最大的遗留痛点，建议作为第二阶段。

---

## 12. 测试与验收

### 12.1 单元测试（Node 内置 `node:test`，无新依赖）

| 用例 | 断言 |
| --- | --- |
| `mapMatchesQmstreamEncryptMapL` | 对齐 Python 测试的期望字节数组 `[0x3F,0x8A,0xC1,0x49,…]` |
| `mapDoesNotWrapAtExactly0x7fff` | 0x7FFF 处不取模、0x8000 处等价于 1 |
| `mapIsSymmetric` | 解密两次还原 |
| `rc4IsSymmetricAcrossSegments` | 12000 字节跨 3 段，解密两次还原 |
| `acceptsRawApiKeyWhenTeaBodyIsNotEncV1` | 原始 key（长度 32，对齐 8 字节）不被误判 |
| `detectsHeaders` | ogg/flac/m4a/mp3/bin |
| `teaRoundtrip` | TEA 块加解密可逆 |
| `footerParse` | 构造 192 字节 footer，解析出 mid / resFilename / audioLen |
| `ekeyPayloadShape` | GetEVkey payload 结构与 qmunlock 一致（用假响应断言解析） |
| `metadataBatchSplit` | mid 列表按 50 个切批 |

### 12.2 集成测试

- 用**真实 `.mgg` 样本**（需用户提供一个 QQ 音乐下载的加密文件）跑通：footer → ekey（需有效 authst）→ 解密 → `ffprobe` 能识别且时长 > 0 → 落盘 → 入库 → `hlsgen` 能生成 master.m3u8 → 播放器能出声。
- 无凭据场景：贴 ekey 路径能独立跑通（不依赖 authst）。

### 12.3 验收标准

1. `/mv` 下的 `.mgg/.mflac/.mmp4` 能在后台文件列表里看到，台账信息（mid、资源名）正确。
2. 提供有效 authst 后，一键批量解密：成功率 ≥ 95%（失败项有明确中文原因）。
3. 解密后的曲目在曲库里显示为「歌手 - 歌名」，有时长、可点唱、声音正常。
4. 容器重建后，已解密曲目仍在（解密产物在 `/data`，`qqm_files` 在 SQLite）。
5. 粘贴 ekey 路径在完全无 authst 的情况下同样能完成解密。

### 12.4 实际验证结果（2026-12-24）

**单元测试**：`node --test tests/*.test.js` → **20 个用例全部通过**。

**容器内端到端**（`node tests/tools/e2e-check.js`）：

| 检查项 | 结果 |
| --- | --- |
| 设置管理员密码 / 登录 | ✅ |
| 粘贴 ekey（无 authst 的兜底路径） | ✅ 保存 1 条 |
| 扫描加密文件 | ✅ 发现 1 个 |
| 批量解密任务 | ✅ 成功 1 / 失败 0 |
| 台账状态 = `decrypted`，来源 = `pasted` | ✅ |
| 曲库出现该曲目，且带解密产物路径 | ✅ `/data/qqm/decrypted/0039MnYb0qxYhV.ogg` |
| 曲名/歌手/时长自动补全 | ✅ 「晴天 / 周杰伦 / 269s」（真实调用 QQ 音乐接口） |
| **全量扫描后曲目仍在曲库（未被误删）** | ✅ 关键回归点 |
| `master.m3u8` / `audio0.m3u8` / `.ts` 分片 | ✅ 均可取，分片 75 KB |
| 纯音频曲目不生成视频轨 | ✅ |

**逐字节一致性**：容器内解密产物的 sha256 与原始明文完全相同
（`4a6fbc4c…c8409`），`ffprobe` 识别为 `ogg / 5.000000s`。

**负向路径**：

| 场景 | 结果 |
| --- | --- |
| 无效 authst | ✅ 返回可读原因「QQ 音乐未返回 ekey：可能是 authst 已过期…」，不是 500 |
| 没有 ekey 时发起解密 | ✅ 任务以失败收尾，原因写入台账「缺少 ekey：请在后台录入…或粘贴该文件的 ekey」 |
| 失败后服务仍正常 | ✅ `/api/stats` 正常 |

**仍需真实样本验证的部分**：

- EncV2 前缀的两层 TEA 剥壳（真实 QQ 音乐返回的 EncV2 ekey 样本）。
- `platform` 参数：默认 `27`（Windows 客户端）。若曲库里的文件来自 macOS 客户端下载，需要改成 `20`。

### 12.5 真实样本验证（2026-12-24，本机 QQ音乐 客户端登录态）

在用户本机曲库（`C:/Users/kymjs/Music/VipSongsDownload`）里找到 **289 个真实加密文件**
（286 个 `.mflac` + 3 个 `.mgg`），逐项验证：

| 检查项 | 结果 |
| --- | --- |
| footer 解析（289 个真实文件） | ✅ **100% 成功**：mid、资源文件名、密文长度全部正确（密文长度 = 文件大小 − 192） |
| 用本机 QQ音乐 进程内存里的真实 authst 换 ekey | ✅ GetEVkey 正常返回 ekey（`.mflac` 364 字符 / `.mgg` 456 字符） |
| 真实 `.mflac` 解密（28.7 MB） | ✅ 产物为有效 FLAC：`flac / 44100Hz / 2ch / 225.5s / 1017kbps` |
| 真实 `.mgg` 解密（8.1 MB） | ✅ 产物为有效 OGG：`vorbis / 44100Hz / 2ch / 259.8s / 249kbps` |
| 曲名/歌手/时长自动补全 | ✅ 「Here With You / Asher Monroe / 225s」「特别的人 / Chanlex / 259s」 |
| 入库与 play_path | ✅ 两首都以 `source='qqm'` 入库，`play_path` 指向解密产物 |

**与参考实现的逐字节交叉验证**（把 qmunlock 的 Python 实现 `qmunlock/qmc2.py` 拿进容器，
对同一个真实文件、同一个 ekey 分别解密）：

| 文件 | 派生密钥长度 | 数据层算法 | JS 实现 sha256 | Python 参考 sha256 | 一致 |
| --- | --- | --- | --- | --- | --- |
| `Asher Monroe - Here With You.mflac` | 256 B（≤300） | **Map-XOR** | `b9982456…beb7b77` | `b9982456…beb7b77` | ✅ |
| `Chanlex - 特别的人_H.mgg` | 512 B（>300） | **分段 RC4** | `6f4d8fe3…a9a1e` | `6f4d8fe3…a9a1e` | ✅ |

也就是说：**两条数据层路径都在真实文件上与参考实现逐字节一致**，生产链路（流式分块解密）
产物的 sha256 也与整文件解密完全相同。

顺带得到的两个事实：

- 真实 ekey **不是 EncV2 形态**（base64 解码后不以 `QQMusic EncV2,Key:` 开头），
  派生密钥长度因资源而异（256B → Map-XOR，512B → RC4），两条路径都会被用到。
- 真实 `.mgg` 的资源文件名是 `O8M…` 前缀、`.mflac` 是 `F0M…` 前缀，
  换 ekey 时必须原样回传（footer 里拿到的就是正确的那个）。

### 12.6 原地替换与"复用已有产物"的真实验证（2026-12-24）

#### 用户曲库里的现状

用户音乐库里今天 13:45 出现过一批带封面和 TITLE/ARTIST/ALBUM 标签的
`.flac` + `.ogg`（283 + 2 个），与 `.mflac` / `.mgg` 并存 —— 经 ffprobe 确认是
**已经解密好的普通音频**（时长与本项目解出的产物完全一致），由另一套工具批量
生成，与本项目代码无关。这正是"复用已有产物"逻辑要照顾的对象。

逐条统计（`music/VipSongsDownload`）：

| 情况 | 数量 | 处理方式 |
| --- | --- | --- |
| 有同名普通音频产物 | 283 | **复用**（不覆盖，保住封面与标签，不需要 ekey） |
| 没有产物 | 3 | 走正常解密（`庾澄庆 - 春泥`、`王心凌 - 我会好好的`、`萧亚轩 - 遗失的心跳`） |

#### 实测结论

| 检查项 | 结果 |
| --- | --- |
| 复用路径：产物 sha256 | ✅ 替换前后一致（`14ff2a33…` → `14ff2a33…`），文件未被覆盖 |
| 复用路径：封面与标签 | ✅ 封面视频流 1 → 1，标签内容逐字节一致 |
| 复用路径：加密源文件 | ✅ 已删除（同目录、同 stem，只换扩展名） |
| 复用路径：曲库 song id | ✅ **保持不变**（id 226 / 37 / 38 / 120 / 39…），`play_count`、收藏不受影响 |
| 复用路径：曲库元数据 | ✅ `source` 由 `local` 变为 `qqm`，补上 `source_mid` 与 `duration` |
| 复用路径 **不需要 ekey** | ✅ 屏蔽凭据（模拟 authst 过期）后复用依然成功 |
| 批量任务（5 个样本） | ✅ 5/5 成功，加密源全部删除，曲库 song id 全部保留 |
| 全库扫描回归 | ✅ 扫描前后曲库总数 320 不变，5 首 QQ 曲目全部存活，无加密文件残留入库 |
| 单元测试 | ✅ 23/23 通过 |

#### 那 3 个解不开的文件

`春泥` / `我会好好的` / `遗失的心跳` 三个文件用当前 ekey 解不开，
报错"ekey 与该文件不匹配"。实测定位如下：

| 观察 | 数据 |
| --- | --- |
| 同一把 ekey 解 **CDN 上现下载的同一资源** | ✅ 成功，产物为合法 FLAC（`fLaC` 头，`256.000998s`，与接口时长 256s 一致） |
| 同一把 ekey 解 **本地这份文件** | ❌ 失败，首块不是任何已知容器 |
| 本地文件与 CDN 文件的字节 | ❌ 从第 0 字节起就不同（本地 27,925,607 B 密文 vs CDN 27,908,117 B） |
| 换 `platform`（27 / 20 / 19）取 ekey | ❌ 三者拿到的是同一把 ekey，结果一样 |

也就是说：**解密实现本身没有问题**（同一把 ekey 能把当前资源解成完全合法的
FLAC），而是**本地这三个文件的字节与当前 CDN 上的资源不是同一份**（从第 0 字节
起就不同，长度也不同：本地密文 27,925,607 字节 vs CDN 27,908,117 字节）。

处理方式：**保持原文件不动**，台账标记 `failed` 并写明原因，不做任何猜测性替换。
如果确实需要这三首，可行的做法是从 QQ 音乐客户端重新下载对应曲目（会拿到与
当前密钥配套的新文件），再走一次批量解密。**是否要由服务端自动从 CDN 回源
下载并替换，本轮未做** —— 那会用另一份内容替换用户本地文件，属于超出用户
请求范围的行为，需要你确认后再做。

> 已核实但**不写入用户文件**的一个副作用：服务端在"强制重解"时如果目标位置
> 已有带封面的产物，会先把旧封面抠出来、解密完再贴回去（音频流直接 copy，
> 不重编码）。此前版本是直接覆盖，实测会丢掉内嵌封面。



---

## 13. 实施步骤（下一轮）

| 步骤 | 内容 | 产出 |
| --- | --- | --- |
| 1 | `qqm/qmc2.js` + `qqm/footer.js` + 单元测试 | 算法层可测 |
| 2 | `qqm/ekey.js` + `qqm/metadata.js` + `qqm/credentials.js` | 外部依赖层 |
| 3 | `db.js` 建表/迁移 + `qqm/store.js` + `qqm/decryptor.js` | 解密编排层 |
| 4 | `scanner.js` / `hlsgen.js` 接入 | 曲库与播放打通 |
| 5 | `index.js` 路由 + `web/admin` 面板 | 后台可用 |
| 6 | 集成测试 + 真实样本验收 | 交付验收 |

工作量预估：**纯代码约 1,600 行**（服务端 ~1,300 / 前端 ~300），不含测试与文档。

---

## 14. 遗留问题

1. **authst 22 小时过期**是本方案的核心痛点。第二阶段的"PC 端取钥匙助手"能根治，但需要额外工程；在此之前只能靠后台手工重录 + 粘贴 ekey 兜底。**是否要做助手，等你决定。**
   > 缓解措施：复用判定已提到换 ekey 之前 —— 已有对应普通音频的那批文件，
   > 即使 authst 过期也能完成"加密文件 → 普通音频"的替换（见 §7.4）。
2. **服务器出网**：容器需要能访问 `u.y.qq.com` / `c.y.qq.com`。飞牛 NAS 上通常没问题，但若部署在纯内网，此功能不可用（需明确提示）。
3. **QQ 音乐客户端资源名与 mid 的对应**：footer 里的 `resFilename` 是下载时的资源名（如 `O4M0001oKbZM0vSt49.mgg`），换 ekey 必须原样传回；已按 qmunlock 验证过的规则实现，但需要在真实样本上确认。
4. `platform` 取值：默认 `27`（Windows 客户端）。若曲库里的文件来自 macOS 客户端下载，需要改成 `20`；后续可按 footer 特征自动推断。实测这三个文件在 27/20/19 下拿到的是同一把 ekey。
5. **仓库卫生**：`qmunlock/` 目前在外层仓库里是未跟踪目录（且自带 `.git`），建议加入 `.gitignore` 或改为 submodule，避免误提交。
6. **3 个文件与当前 ekey 不配套**（`春泥` / `我会好好的` / `遗失的心跳`）：本地字节与当前 CDN 资源不同（见 §12.6）。本轮保持原文件不动，等用户在 QQ音乐 客户端重新下载后重跑批量解密即可。**服务端自动 CDN 回源替换未实现** —— 那会用另一份内容覆盖用户本地文件，需要用户明确同意。
7. **音乐库挂载必须可写**：原地替换需要往源目录写文件。本机 `docker-compose.yml` 里 `C:/Users/kymjs/Music:/mv/music` 已去掉只读限制；NAS 版 `app/docker/docker-compose.yml` 的 `/vol1/@appshare/junyao-ktv/mv:/mv` 本身就可写，无需改动。
