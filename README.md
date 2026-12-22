# BuckyOS Secret Box

一个基于 BuckyOS 的零知识密码管理器 static-web App：Vite + React + TypeScript，接入 BuckyOS 浏览器 SDK 身份与用户对象桶。

- App DID: `did:bns:secret-box.wugren100`
- App name: `secret-box`
- Owner: `did:bns:wugren100`
- Version: `0.1.6`
- SDK / 项目 CLI: `buckyos` 0.7.208

## 功能

- 从已登录的 BuckyOS 桌面打开时沿用当前 Zone 账户。匿名或外部身份会看到登录提示。解锁保险箱仍需主密码。
- 一条记录一个对象。密码条目支持锁定时浏览元数据，打开详情后才解密密码和备注。文章保留独立加密的摘要与正文。
- 密码条目与加密文章条目；支持搜索、类型筛选、收藏、软删除与回收站恢复。
- 每条记录保留完整桶版本历史，可逐版本查看（只读）。
- 加密备份导出；导入会用备份完全覆盖当前保险箱，需要备份时的主密码，导入后仍使用当前主密码解锁。
- 修改主密码：生成新盐/KEK/DEK，重新加密全部记录及历史版本；修改前提示先导出备份。
- 5 分钟无操作自动锁定；刷新后回到锁定状态。

## 目录结构

```
dapp_meta/          PIKG 元数据（纳入版本控制）
  app.json          AppDoc：DID、owner、secret_box 桶、配额、版本
  pikg.json         打包配置：子包 web 指向 ../web/dist
app/
  index.html        网页 App 入口
  buckyos-client.ts SDK 初始化、身份读取、登录、桶客户端辅助
  vault/            网页建库、备份、恢复和改密编排
  ui/               锁定页、保险箱、卡片、弹层、Toast
  App.tsx           身份与保险箱状态编排
  styles.css        浅色主题与响应式样式
shared/vault/       共用模型、校验、加密、存储、会话和桶寻址
extension/          Manifest V3 浏览器扩展源文件
extension/dist/     Chrome 和 Edge 解包安装产物
web/dist/           Vite 构建输出（网关托管的内容）
dapp_dist/          PIKG 打包输出（可重新生成）
```

## 存储模型

- 桶：`secret_box`，`data` / `app_data` / 用户作用域 / `versioning: true`，App 池 64 MiB、桶 32 MiB、最多 4096 对象。
- 布局：

```text
secret_box/
  current.json
  generations/<generation_id>/keyring.json
  generations/<generation_id>/items/<uuid>.json
```

- 新写入的 `current.json` 记录当前代际。列表字段保存在对应的条目与 Bucket 绑定上。
- `keyring.json` 保存主密码派生参数和代际公钥。主密码依次经过 PBKDF2-HMAC-SHA-256（600,000 次）和 Argon2id，派生代际密钥对。每条记录使用 HPKE 封装独立的 DEK。
- `items/<uuid>.json` 是单条记录容器。版本 2 的密码记录在 `metadata` 中保存名称、账号、标签、类型、完整网址、收藏和删除状态，`secret` 使用 AES-256-GCM 加密密码和备注。文章容器版本为 1，`summary` 与 `secret` 分别加密。
- 备份导入通过“新代际写入 + `current.json` 原子切换”完全覆盖当前数据；修改主密码通过全量重加密生成新代际。

## 本地开发

```sh
npm install
npm run dev          # http://localhost:5173
```

本地不在 Zone 内时 SDK 以匿名身份运行，可以下载扩展。创建或解锁保险箱需要安装到 Zone 并由网关托管。

在密匣页面右上角点击「下载浏览器扩展」，旁边的问号可查看 Chrome 和 Edge 安装步骤。也可在密匣站点地址后加 `/downloads/secret-box-extension.zip` 直接下载。本地运行 `npm run dev` 时可访问 [本地扩展下载地址](http://localhost:5173/downloads/secret-box-extension.zip)。扩展使用所在应用包的身份，请从需要连接的密匣站点下载。

`app/`、`shared/` 和 `extension/` 共用仓库根目录的 npm 依赖。运行 `npm run build:extension` 生成独立的 `extension/dist/`，可解包安装到 Chrome 或 Edge。密匣扩展支持连接现有的 BuckyOS 保险箱，并在授权站点保存和填充密码。 [浏览器扩展的安装与使用](extension/README.md)

## 构建与打包

### 按渠道打包

首次使用先执行 `npm ci`。在项目根目录任选一条命令即可完成类型检查、前端构建和本地 PIKG 打包。

| 命令 | 配置 | App DID | 安装包 |
|---|---|---|---|
| `npm run pack_dev` | 自动生成 `channels/dev.json` | `did:bns:secret-box.<本机所有者>` | `dist/dev/secret-box-<version>.pikg` |
| `npm run pack_production` | `channels/production.json` | `did:bns:secret-box.wugren` | `dist/production/secret-box-<version>.pikg` |

两个渠道沿用 `dapp_meta/app.json` 的名称、版本和展示信息。渠道的 `owner` 同时作为作者，前端和安装包使用同一个 App DID。切换所有者会改变 App DID，原保险箱仍由原身份访问。重新打包会替换同渠道同版本的包。

每次开发打包和部署都会读取 `BUCKYOS_ROOT` 下的 `etc/node_identity.json`。未设置时，Windows 默认使用 `C:\buckyos`，其他平台使用 `/opt/buckyos`。目标取自 `zone_did`，App 所有者取自 `owner_did`，后者缺失时使用单标签 BNS Zone DID。节点信息缺失或无效时会停止，请检查本机 BuckyOS 安装和 `BUCKYOS_ROOT`。无需手工填写开发配置，`channels/dev.json` 每次都会覆盖，和开发包、临时安装计划一起由 Git 忽略。

### 打包并上架正式版

在项目根目录选择以下一条命令。两条都会向正式 Zone 提交新包，请先确认版本。第一条使用已配置的 `production` Profile，第二条直接指定远程桌面的域名（将 `zone.example.com` 换成实际域名）。

```sh
npm run publish:production
npm run publish:production -- --zone zone.example.com
```

使用已安装的 BuckyOS CLI（支持 `app publish <pikg>`，例如 0.7.233），默认位置为 Windows 的 `C:\buckyos\bin\buckyos.cmd` 或其他系统的 `/opt/buckyos/bin/buckyos`，可用 `BUCKYOS_ROOT` 指定安装目录。Profile 的 `zone` 填域名，使用 HTTPS。请用有上架权限的用户身份，按 CLI 提示登录或确认操作：命令会调用两次 CLI（先核对身份，再提交上架），每次都要输入用户名和密码；有密码的会话在提交前还可能按提示再次输入密码确认。

命令从当前代码构建临时正式包，核对包信息、远程 Zone DID 和登录身份后上传。不会使用或覆盖 `dist/production` 中已有的包。成功时显示版本、摘要和 App DID。上架时由 OOD 签署用于发布 App DID 的 AppDoc，命令不会给包内文件签名。要发布已单独签名的包，请使用下面的手动上架命令。

若提示登录失败、未能提交或同版本内容冲突，说明尚未发布或未发生变更，修正后重试即可；若提示已上架但 DID 发布失败，或结果未确认（例如超时），请先在「应用服务 → 我上架的包」核对版本、摘要和当前发布状态。命令不会自动重试、升版或创建分享链接。同版本内容冲突时，确认后修改 `dapp_meta/app.json` 的版本并同步 `dapp_meta/pikg.json` 的文件名。需要分发时，在货架选择「分享此版本」。

### 手动上架（可选）

打包只生成本地包，不登录、签名、安装或上架。下面的手动上架示例需要自行配置对应的 CLI Profile。本地开发部署无需配置 Profile。项目锁定的 CLI 0.7.208 仅支持目录形式的候选包发布。以下上架示例使用 0.7.233，需要支持 `app publish <pikg>` 的 Zone 和已配置的管理员身份。

先运行对应的身份检查，确认实际账号和目标 Zone 与渠道的 owner 一致。已有的身份、地址和会话环境变量可能覆盖 Profile。

```sh
npx buckyos@0.7.233 --profile dev auth whoami
npx buckyos@0.7.233 --profile production auth whoami
```

仅在确定要上架时执行对应渠道的一条命令，版本号以实际产物为准。上架后检查返回的 `did.published`，确认 App DID 也已发布。

```sh
npx buckyos@0.7.233 --profile dev app publish ./dist/dev/secret-box-0.1.6.pikg
npx buckyos@0.7.233 --profile production app publish ./dist/production/secret-box-0.1.6.pikg
```

### 默认构建流程

```sh
npm run build                                  # tsc 类型检查 + vite build -> web/dist
npx buckyos pikg doctor                        # 校验 app.json / pikg.json / 构建产物
npx buckyos pikg build ./dapp_meta             # 生成 dapp_dist 与 appdoc 对象
npx buckyos pikg pack ./dapp_dist              # 打包 secret-box-<version>.pikg
npx buckyos pikg info ./dapp_dist/secret-box-0.1.6.pikg
```

`pikg info` 输出当前构建的包摘要、AppDoc 对象 ID 和签名状态。

## 测试安装

### 在本机反复调试（Windows）

```powershell
npm run deploy:dev
```

该命令通过 `install-local-zone.bat -Dev` 进入 `install-local-zone.ps1`，自动运行 `npm run pack_dev`。在交互终端中，脚本会提示输入控制面板管理员用户名（默认本机 owner 名称）和隐藏显示的密码，向本机 verify-hub 申请短时 sudo 会话令牌，并把会话令牌传给本机 CLI；同时直接指定本机网关 `http://127.0.0.1:3180` 和 Zone，不写全局 Profile 或私钥。密码不回显、不落盘，临时令牌文件在退出时删除。

非交互环境（例如重定向输入输出）无法提示登录，可通过 `-SessionTokenFile` 传入已有控制面板管理员会话文件：

```powershell
npm run deploy:dev -- -SessionTokenFile "C:\path\to\session-token.txt"
```

首次部署会生成安装计划。已有安装时先预检升级。脚本不使用 `--policy local-developer`：版本相同且包摘要一致时跳过，版本相同但内容有变化或降级会被拒绝，需要先调高 `dapp_meta/app.json` 中的 `version` 并同步 `dapp_meta/pikg.json` 中的 `pikg_file`。脚本核对最终 App DID、版本和部署摘要。若权限不足或预检被拒，请检查管理员登录和系统版本。

### 默认元数据安装（Windows）

如需使用仓库的默认 App 身份和严格升级规则，在仓库根目录运行以下命令。

```bat
install-local-zone.bat
```

在 PowerShell 中可运行 `.\install-local-zone.bat` 或直接运行 `.\install-local-zone.ps1`。首次拉取仓库后先运行 `npm ci`。脚本调用本机 CLI 和本机 Zone 网关，安装任务完成后会核对部署的版本及包摘要并输出 App 状态。在交互终端中，没有会话文件时会提示管理员用户名和密码；若等待超时，请先用 CLI 查询任务状态再重试。

在非交互环境或设备身份缺少安装权限时，可以传入已有的控制面板用户会话文件（`-Dev` 同样使用）：

```bat
install-local-zone.bat -SessionTokenFile "C:\path\to\session-token.txt"
```

第一次运行时，脚本会生成临时安装计划。已有安装时，脚本会先预检升级。要部署修改过的代码，请先调高 `dapp_meta/app.json` 中的 `version`，并同步 `dapp_meta/pikg.json` 中的 `pikg_file`。安装完成后，从 BuckyOS 桌面打开「密匣」（英文桌面显示 **Secret Box**）。

### 分步安装

安装需要 Zone 环境中可用的控制面板管理员身份（session）。本机已安装 BuckyOS（Zone `did:bns:wugren100`，设备 `did:bns:ood1.wugren100`），控制面板 CLI 位于 `C:\buckyos\bin\buckyos.cmd`：

```sh
buckyos auth whoami

buckyos --non-interactive app fetch ./dapp_dist/secret-box-0.1.6.pikg \
  --plan plan.json

buckyos --non-interactive --yes --timeout 10m app install \
  ./dapp_dist/secret-box-0.1.6.pikg --plan plan.json

buckyos app status did:bns:secret-box.wugren100
```

从原 App `did:bns:secret.wugren100` 切换时，`secret-box` 会作为新 App 安装并使用独立的保险箱。旧数据仍由原 App 访问。

升级时：调高 `dapp_meta/app.json.version`，同步 `dapp_meta/pikg.json.pikg_file`，重新 build/pack，然后 `buckyos app install <new.pikg> --dry-run`（确认 `plan_use UPGRADE`）再正式安装。只有管理员私钥会话可以使用 `--policy local-developer` 覆盖同版本内容。

## 修改 owner / App 身份

`owner` 参与 App DID 推导：`did:bns:<name>.<owner>`。**首次安装前**可以直接改：

1. 修改 `dapp_meta/app.json`：
   - `owner`: `did:bns:<new-owner>`
   - `did`: `did:bns:<name>.<new-owner>`（保持一致）
   - 按需修改 `author`
2. 重新执行构建与打包命令。

App 一旦安装，改 owner 等于换了 App 身份，已有数据不会跟随，应视为一个新 App。

## 安全与限制

- 主密码与解锁私钥在客户端内存中使用。
- 有桶访问权限的 BuckyOS 账号可读取密码条目的明文元数据。解锁后通过 AAD 验证元数据与记录密文的关联。
- 插件锁定列表可浏览密码元数据。文章摘要在解锁后读取，密码、备注和正文按需解密。
- ZIP 备份继续加密密码记录的摘要和网址，使用导出时的主密码读取。忘记主密码会失去对相应加密内容的访问。
- 被攻破的浏览器、恶意 App 包/网关、XSS 或设备恶意软件仍可获取解锁后的明文。
