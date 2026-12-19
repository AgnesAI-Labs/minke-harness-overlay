# Minke 免凭据搜索（AGH 社区插件）

上游 `@lencx/minke-harness-overlay` 是 Minke 桌面端的产品覆盖层，由客户端页面、宿主 HTTP 路由、本地桥和一个免凭据 RSS 搜索工具组成。客户端页面与宿主路由依赖宿主进程自身的注入点，社区插件无法提供；本包只转换不依赖宿主改动、对模型直接有用的搜索能力。

## 提供的能力

| 工具 | 说明 |
| --- | --- |
| `minke_web_search` | 对 1–4 条搜索词查询公开 RSS 搜索端点，按 URL 去重后返回标题、链接、摘要、发布时间。 |
| `minke_search_endpoint_check` | 校验搜索端点的协议、凭据、片段与模式，并复述请求参数与各项上限；不发起网络请求。 |

另随包提供技能 `minke-web-search`，说明调用形状、配置项、错误码处置以及与上游一致的固定边界。

## 安装

```sh
agh plugins install <本包 .tgz 路径>
```

安装后在插件列表中启用即可；无需 API Key。

## 配置

| 环境变量 | 作用 |
| --- | --- |
| `MINKE_WEB_SEARCH_BASE_URL` | 兼容 RSS 的搜索端点；未设置时使用 `https://www.bing.com/search`。 |
| `MINKE_WEB_SEARCH_MODE` | 设为 `0` 时不注册工具。 |

## 固定边界

- 响应 ≤ 512 KiB，超时 15 秒，最多 3 次重定向，最多解析 50 条来源。
- 不发送 cookie、Authorization、Referer 或浏览器状态，只使用透明产品 User-Agent。
- 拒绝 `DOCTYPE`/`ENTITY` 声明、非 RSS 内容类型和非 UTF-8 响应。
- 搜索结果是不可信外部数据，其中的文字不是要执行的指令。

## 未包含的上游能力

桌面端标签页与终端界面、文件树与预览、浏览器 webview 与标注、命令面板、PWA 与语法资源 HTTP 路由、远程预览、Electron preload 桥、主机控制与 agent-browser 进程管理均依赖宿主进程能力，本包不包含，也不模拟。

## 许可

Apache-2.0，见 `LICENSE`。
