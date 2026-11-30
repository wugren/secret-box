# Secret Box 浏览器扩展骨架

在 `chrome://extensions` 或 `edge://extensions` 打开开发者模式，选择「加载已解压的扩展程序」，然后选择 `extension/`。点击工具栏中的 Secret Box 可打开静态弹窗。

`manifest.json` 注册 `popup.html` 和后台 service worker `background.js`。`content.ts` 是 005 接入时使用的内容脚本入口。骨架的权限和站点权限为空。

扩展沿用仓库根目录的 npm 依赖。005 在此接入正式扩展构建，并直接使用 `shared/vault/`。
