# dsh-commit-plugin

DSH 插件包：宿主一半是 `index.js`（git 能力 + 同源接口），浏览器一半是 `client.js`（提交面板）。

## 必做

- 每完成一个功能或修复，往 `CHANGELOG.md` 的 `## [未发布]` 追加一条，一句话说清改了什么，
  用用户能听懂的话，不要只复述函数名。发版时把该段改名为 `## [x.y.z] - YYYY-MM-DD`。
- 只记用户能感知的变化：测试、内部重构、脚本调整一律不写进 changelog。
- 改 `client.js` 的文案要同步 `zh` / `en` 两张 i18n 表；加接口要同步 README 的路径列表。
- 提交类改动跑 `npm test`（`admission` → `smoke` → `client-smoke` → `render`），它会绑定
  127.0.0.1 端口，需要在沙箱外运行。

## 参考

- 界面和配置项的说明在 `README.md`，英文一份在 `README_en.md`，改行为时两份一起改。
- 本地联调：把 `~/.dsh/profiles/desktop/node_modules/dsh-commit-plugin` 软链到本仓库；
  改 `index.js` 要完全退出并重开 DSH，只改 `client.js` 刷新窗口即可。
