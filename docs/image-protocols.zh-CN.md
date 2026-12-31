# 图片模型与自定义协议

## 选择模型

在输入框点「生成图片」后打开图片模型菜单。桌面端会读取当前 Pi 环境注册的图片模型、协议和输入能力。这个步骤不会向供应商发起生图请求，也不会尝试逐个验证账号额度。

通过「从提供商发现图片模型」选择一个提供商，或在模型页获取模型列表。桌面端只查询选中的提供商，识别接口、图片输入、图片输出和编辑能力。仅能识别图片的对话模型不会因此被当作生图模型。只返回 ID 时，已知名称会作为候选显示。保存前可以修改推荐的 API。没有被识别的 ID 可以在模型页手动添加。

| 提供商行为 | 协议 |
| --- | --- |
| 文生图使用 `/images/generations`，编辑使用 `/images/edits` | `openai-images` |
| 通过 `/responses` 调用生图工具 | `openai-responses-image`，需另选同一提供商的主模型 |
| Gemini 原生 `generateContent` | `google-generative-ai-image` |
| Grok Imagine 原生图片接口 | `xai-images` |
| OpenRouter 图片接口或聊天补全接口 | `openrouter-images` 或 `openrouter-chat-images` |
| Pi 图片服务 | `pi-image` |

Pi 已注册的其他图片接口由当前运行时处理。具体能力取决于当前环境和供应商。协议列表不能证明某个账号有权调用该模型。

## 注册新的 JSON 接口

在模型页添加或编辑图片模型，点「新建协议」。同一个协议可绑定多个图片模型。提供商的基础地址和凭据由 Pi 解析。协议中不要填写密钥、请求头、完整网址或本机路径。

例如，提供商基础地址为 `https://example.invalid/v1`，生成接口为 `POST /v1/paint/generate`，响应中的图片位于 `pictures` 数组的 `pixels` 字段。填写协议 ID `custom-studio`、请求路径 `paint/generate`，响应字段填 `pictures.*.pixels`。请求体可以写成以下 JSON。

```json
{
  "model": "$model",
  "request": {
    "text": "$prompt",
    "ratio": "$aspectRatio",
    "size": "$size"
  }
}
```

在「图生图」里启用参考图，填写编辑路径，例如 `paint/edit`。若请求体或响应结构不同，分别填写编辑模板和响应字段。以下示例使用所有参考图。

```json
{
  "model": "$model",
  "text": "$prompt",
  "references": "$images"
}
```

- 变量必须是完整的 JSON 字符串值。每个请求体都需要 `$prompt`。未指定尺寸或比例时，对应的可选字段会省略。
- `$images` 表示参考图数据 URL 数组，`$image` 表示首张图片的数据 URL，`$imageBase64` 表示首张图片的纯 Base64 内容。
- 响应路径用点号分隔。数组索引从 0 开始，`*` 遍历数组。只接受内嵌的 PNG、JPEG、WebP 或 GIF。不会下载供应商返回的外链。
- 自定义协议支持单次 JSON POST。需要文件分段上传、异步轮询或特殊签名的服务需使用相应的原生适配器。

## 配置位置与 SSH

协议保存在当前 Pi 用户目录的 `image-apis/<协议 ID>.json`。默认是 `~/.pi/agent/image-apis/`，设置 `PI_CODING_AGENT_DIR` 后跟随该目录。桌面端也会读取符合相同结构的协议文件。每个文件最多 16 KiB，最多 48 个协议。文件中不保存版本字段。桌面端保存前检查文件版本，并阻止删除仍被图片模型使用的协议。

SSH 目录和协议管理需要桌面端安装的第 45 版或更新的启动器，且需支持 `pi-image-catalog-v1`。配置跟随远端的活动 Pi 用户目录，包括已启用的项目隔离目录。使用新协议前请重启已有 Agent 会话，让 Pi 加载新注册的模型。直接生图会在每次请求时重新读取配置。
