# CoT Translation

Read the model's reasoning (thinking) rows in your own language. A row that you expand translates itself, and every row keeps an original/translation toggle.

## What it does

- Watches expanded reasoning rows only. A collapsed row is never read.
- Translates per finished paragraph, so a streaming row only pays for the text that is new.
- Sends a still-growing row only its finished paragraphs; the tail waits for the text to rest (default 2 s).
- Batches up to four short paragraphs into one request and caches paragraph by paragraph.
- Rejects an answer that only echoes the source or ignores the target script.
- A paragraph already written in the target language is kept as is, with no request.
- Retries 429/5xx with backoff, then holds a cool-down instead of hammering the channel.
- Shows the translation inside the row and switches the button to "original".
- Settings live in the plugin panel. The composer keeps one small toggle.

## Channels

| Channel | Cost | Credential |
| --- | --- | --- |
| Free - Google translate | no model quota | none |
| Paid - an added model | that model's price | the key already in this app |
| Paid - custom endpoint | that service's price | your own OpenAI-compatible key |

The custom channel accepts nine declared endpoints: DeepSeek, OpenAI, Moonshot, SiliconFlow, OpenRouter, Zhipu BigModel, Alibaba DashScope, Groq, Mistral. The panel has a connection test.

## What it is not

- It does not change the session record, the model context or any reasoning parameter.
- It does not read files, windows or other plugins.
- It does not collect telemetry. Nothing is sent anywhere except the channel you select.
- It does not translate a collapsed row or its preview.

## Permissions

| Permission | Why |
| --- | --- |
| `renderer.extension` | read the expanded reasoning text and show the translation in the row |
| `models.list` | fill the model list in the panel |
| `agent.complete` | translate through an added model |
| `net.fetch` | the free Google channel and the custom endpoint |
| `ui.panel` | host the settings panel |

Network access is limited to the ten declared domains.

## Limits

- The free Google endpoint can answer 429 (rate limit) and is not guaranteed.
- The custom API key is stored as plain text in this machine's plugin settings.
- Reasoning rows have no public plugin slot, so the row decoration is DOM based and may break if that markup changes.
- The translation renders as plain paragraphs. Markdown code highlighting may be lost. The original is always one click away.
- The cache lasts for the running app only.

---

# 思考过程翻译

用你自己的语言读模型的思考内容。展开的那一行会自动翻译，每行都保留原文与译文切换。

## 功能

- 只处理已展开的思考行。折叠行不读取。
- 按「已完成的段落」翻译，流式过程中只为新增文字付费。
- 增长中的行只送已完成段落，尾段等文本停稳（默认 2 秒）后再补。
- 短段落最多 4 条合并为一次请求，缓存以段落为单位而不是整行。
- 只回显原文、或语言与目标不符的译文直接丢弃，不会显示。
- 已经是目标语言的段落原样保留，不发请求。
- 429/5xx 分级退避重试，随后进入冷却，避免持续打爆通道。
- 译文显示在行内，按钮切换为「原文」。
- 配置在插件面板里。输入框只保留一个小开关。

## 通道

| 通道 | 费用 | 凭据 |
| --- | --- | --- |
| 免费 · Google 翻译 | 不耗模型额度 | 不需要 |
| 付费 · 已添加的模型 | 该模型价格 | 本应用已配置的 key |
| 付费 · 自定义接口 | 该服务价格 | 你自己的 OpenAI 兼容 key |

自定义通道支持 9 个已声明地址：DeepSeek、OpenAI、Moonshot、SiliconFlow、OpenRouter、智谱 BigModel、阿里云百炼、Groq、Mistral。面板提供连接测试。

## 不是什么

- 不修改会话记录、模型上下文或推理参数。
- 不读取文件、窗口或其他插件。
- 不收集遥测。除你选择的通道外不发送任何数据。
- 不翻译折叠行与预览文本。

## 权限

| 权限 | 原因 |
| --- | --- |
| `renderer.extension` | 读取已展开的思考文本并在行内显示译文 |
| `models.list` | 填充面板里的模型列表 |
| `agent.complete` | 用已添加的模型翻译 |
| `net.fetch` | 免费 Google 通道与自定义接口 |
| `ui.panel` | 提供设置面板 |

网络访问只限声明的十个域名。

## 限制

- 免费 Google 接口可能返回 429（限流），不保证长期可用。
- 自定义 API Key 以明文保存在本机插件设置里。
- 思考行没有公开插件插槽，行内装饰基于 DOM，界面结构改动后可能失效。
- 译文按纯文本段落渲染，Markdown 代码高亮可能丢失，原文一键可回。
- 缓存只在本次应用运行期间有效。

## License

MIT
