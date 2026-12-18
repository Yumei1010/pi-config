# command-chinese

输入 `/` 时显示中文说明，选中后仍插入原命令。输入 `/all` 可按内置命令、扩展、提示模板和技能查看说明。

## 功能

1. **指令名**保留参数提示，来源标签放在说明末尾。比如 `/model` 显示 `<provider/model> — 切换模型`。
2. **子命令**按当前命令查找说明。例如 `/compact` 压缩上下文，`/memory compact` 压缩项目记忆。未知参数保留原说明，文件和其他插件的补全仍交给已有提供方。
3. **MCP 状态**兼容 Pi 1.10 的 `connected · 46 tools · resources` 和旧版的资源数量。前者显示「已连接 · 46 个工具 · 支持资源」。不认识的状态原样保留。
4. **`/all`** 与补全共用翻译表，并列出已知子命令。超过 3500 字符的报告会标示截断。

## 自动汉化钩子

扩展会在会话启动、资源发现、打开 `/all` 时检测新增指令，也会每 30 秒检测一次。每个会话共用一次配置读取，对同一批新增指令只发送一次 `command-chinese:commands-updated` 事件。事件携带 `commands` 和 `untranslated`。

内置翻译表未覆盖的命令优先采用插件自带的中文说明，其次查项目内的 `.pi/command-cn-map.json`。没有翻译时保留原说明，每个命令在当前会话只提醒一次。

配置值须为字符串。用完整调用名可分别配置同名命令，修改后输入 `/reload`。

```json
{
  "review:1": "审查当前变更",
  "review:2": "审查合并请求",
  "skill:plan": "规划行程"
}
```

## 维护和边界

- 从仓库根目录运行 `node --experimental-strip-types --test tests/command-chinese.test.mjs`，对照当前安装的 Pi 内置命令表、TUI 补全器及本仓库的 `/memory`、`/switch` 参数。升级其他插件时还需核对它们的子命令表，例如 plan-mode 的 `src/command.ts`。
- `/mcp` 的汉化范围包括命令、子命令和服务器状态补全。交互菜单、`pi mcp` 命令行输出及服务器下发的工具说明保持原文。
