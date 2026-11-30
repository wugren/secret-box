# BuckyOS Secret Box

一个基于 BuckyOS 的零知识密码管理器 static-web App：Vite + React + TypeScript，接入 BuckyOS 浏览器 SDK 身份与用户对象桶。

- App DID: `did:bns:secret-box.wugren100`
- App name: `secret-box`
- Owner: `did:bns:wugren100`
- Version: `0.1.1`
- SDK / 项目 CLI: `buckyos` 0.7.208

## 功能

- 从已登录的 BuckyOS 桌面打开时沿用当前 Zone 账户。匿名或外部身份会看到登录提示。解锁保险箱仍需主密码。
- 一条记录一个对象；对象内部拆成“摘要密文 + 秘密密文”，列表只解密摘要，打开时才解密密码/正文。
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
extension/          可解包加载的 Manifest V3 扩展骨架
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

- 不存在包含全部条目的汇总索引 JSON。
- `keyring.json` 只保存 KDF 参数与 KEK 包裹后的 DEK，不含条目。
- `items/<uuid>.json` 是单条记录容器，`summary` 与 `secret` 为两段独立 AES-256-GCM 密文。
- 主密码经 PBKDF2-SHA-256（600,000 次）派生 KEK；KEK 包裹随机 DEK；摘要/秘密由 DEK 加密。
- 备份导入通过“新代际写入 + `current.json` 原子切换”完全覆盖当前数据；修改主密码通过全量重加密生成新代际。

## 本地开发

```sh
npm install
npm run dev          # http://localhost:5173
```

本地不在 Zone 内时 SDK 以匿名身份运行，页面只显示登录提示；创建/解锁需要安装到 Zone 并由网关托管。

`app/`、`shared/` 和 `extension/` 共用仓库根目录的 npm 依赖。网页构建从 `app/index.html` 开始，浏览器扩展骨架从 `extension/manifest.json` 加载。扩展骨架的本地加载步骤见 [extension/README.md](extension/README.md)。

## 构建与打包

```sh
npm run build                                  # tsc 类型检查 + vite build -> web/dist
npx buckyos pikg doctor                        # 校验 app.json / pikg.json / 构建产物
npx buckyos pikg build ./dapp_meta             # 生成 dapp_dist 与 appdoc 对象
npx buckyos pikg pack ./dapp_dist              # 打包 secret-box-<version>.pikg
npx buckyos pikg info ./dapp_dist/secret-box-0.1.1.pikg
```

`pikg info` 输出当前构建的包摘要、AppDoc 对象 ID 和签名状态。

## 测试安装

Windows 上，在仓库根目录运行下面的命令即可构建、打包并部署到本机 Zone `did:bns:wugren100`。

```bat
install-local-zone.bat
```

在 PowerShell 中可运行 `.\install-local-zone.bat` 或直接运行 `.\install-local-zone.ps1`。首次拉取仓库后先运行 `npm ci`。脚本调用本机 CLI 和本机 Zone 网关，安装任务完成后会核对部署的版本及包摘要并输出 App 状态。若等待超时，请先用 CLI 查询任务状态再重试。

如果设备身份缺少安装权限，可以传入已有的控制面板用户会话文件：

```bat
install-local-zone.bat -SessionTokenFile "C:\path\to\session-token.txt"
```

第一次运行时，脚本会生成临时安装计划。已有安装时，脚本会先预检升级。要部署修改过的代码，请先调高 `dapp_meta/app.json` 中的 `version`，并同步 `dapp_meta/pikg.json` 中的 `pikg_file`。安装完成后，从 BuckyOS 桌面打开「密匣」（英文桌面显示 **Secret Box**）。

### 分步安装

安装需要 Zone 环境中可用的控制面板身份（session）。本机已安装 BuckyOS 0.7.0（Zone `did:bns:wugren100`，设备 `did:bns:ood1.wugren100`），控制面板 CLI 位于 `C:\buckyos\bin\buckyos.cmd`：

```sh
buckyos auth whoami

buckyos --non-interactive app fetch ./dapp_dist/secret-box-0.1.1.pikg \
  --plan plan.json --policy local-developer

buckyos --non-interactive --yes --timeout 10m app install \
  ./dapp_dist/secret-box-0.1.1.pikg --plan plan.json --policy local-developer

buckyos app status did:bns:secret-box.wugren100
```

从原 App `did:bns:secret.wugren100` 切换时，`secret-box` 会作为新 App 安装并使用独立的保险箱。旧数据仍由原 App 访问。

升级时：调高 `dapp_meta/app.json.version`，同步 `dapp_meta/pikg.json.pikg_file`，重新 build/pack，然后 `buckyos app install <new.pikg> --policy local-developer --dry-run`（确认 `plan_use UPGRADE`）再正式安装。

## 修改 owner / App 身份

`owner` 参与 App DID 推导：`did:bns:<name>.<owner>`。**首次安装前**可以直接改：

1. 修改 `dapp_meta/app.json`：
   - `owner`: `did:bns:<new-owner>`
   - `did`: `did:bns:<name>.<new-owner>`（保持一致）
   - 按需修改 `author`
2. 重新执行构建与打包命令。

App 一旦安装，改 owner 等于换了 App 身份，已有数据不会跟随，应视为一个新 App。

## 安全与限制

- 主密码不落盘、不入 URL、不发服务端；KEK/DEK 仅在内存，锁定即丢弃。
- 摘要/秘密密文通过 AAD 与 `vault_id` 绑定；桶服务只能看到密文、对象键、大小、时间与版本数。
- 列表加载会解密每条摘要，因此已解锁会话可见名称/账号/标签，但不会批量解密密码或正文。
- 备份文件由导出时主密码保护；改密后旧备份仍需旧密码。拿到备份文件与密码的人可以读取保险箱。
- 忘记主密码且未提供恢复码时数据不可恢复。
- 被攻破的浏览器、恶意 App 包/网关、XSS 或设备恶意软件仍可获取解锁后的明文。
