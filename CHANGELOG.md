# 更新日志 / Changelog

本文件记录 Cebian 的所有重要变更。
All notable changes to Cebian are documented in this file.

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/).

约定 / Conventions

- 所有新条目先写入 `## [Unreleased]`，发版时再整体落成版本节。
- 已发布的版本节不可修改。
- 每个小节正文先列中文、后列英文；来自 issue 的变更附 `(#编号)`。

- New entries go under `## [Unreleased]` first; they are promoted to a version section at release time.
- Released version sections are immutable.
- Each section lists Chinese bullets first, then English bullets; issue-driven changes link `(#number)`.

## [Unreleased]

## 1.9.0 - 2026-12-18

### 新增 / Added

- 新增模型：MiniMax-M4（MiniMax、MiniMax (CN)、OpenCode Go、OpenRouter、Vercel AI Gateway），GLM-5.4（Mistral、OpenCode Go、OpenRouter、Vercel AI Gateway），Step 5（OpenCode Go、OpenRouter、Together AI、Vercel AI Gateway），OpenRouter 的 Claude Mythos 5 / 5.1 / 5.2、GPT-5.6 Cyber 与 Qwen4 35B A3B，NVIDIA NIM 的 Mistral Large 4、Kimi K3.1 Pro、Inkling 2 Mini / Small 与 Nemotron 3.5 Bolt E4B，Xiaomi MiMo Plan (CN) 的 MiMo-V2.6-Pro-UltraSpeed，GPT-6.3 Astra（OpenAI、OpenAI Codex、OpenRouter、Vercel AI Gateway），Together AI 的 DeepSeek V4.1 Flash 1017 Spot；其余提供商的内置模型列表也同步到了最新
- 自定义模型开启「推理」后，可以在模型设置里选择「思考参数格式」（OpenAI reasoning_effort、DeepSeek、Qwen · DashScope、Qwen chat template、OpenRouter，默认仍按地址自动识别）：Ollama、vLLM 以及第三方托管的 DeepSeek / Qwen 等选对格式后，把思考档设为「关闭」时会按所选格式向服务端发送关闭思考的参数 ([#66](https://github.com/maotoumao/Cebian/issues/66))
- DeepSeek、zAI（智谱）等通过 API Key 接入的内置提供商，可以在设置里的「额外模型」中添加内置列表还没有的模型：手动填写 Model ID，或在 OpenAI 兼容的提供商上从远端获取后勾选加入；每个额外模型选一个同提供商的内置模型作为参照，请求格式沿用参照模型。参照模型被移出内置列表后，该额外模型会暂时不可用，并在设置里提示重新选择 ([#68](https://github.com/maotoumao/Cebian/issues/68))
- 划词工具条可以设置思考深度：在「设置 → 页面交互」的工具条模型旁选择，默认「不指定」，请求与之前相同。每个工具条操作也能在编辑页的「模型与思考」里单独指定模型和思考深度，默认跟随工具条设置；所选模型不可用时依次改用工具条模型、对话模型 ([#111](https://github.com/maotoumao/Cebian/issues/111))
- 一键总结当前网页：按快捷键 Alt+Shift+S（macOS 上为 ⌥⇧S），或在网页上右键选择「用 Cebian 总结此页面」，会打开侧边栏并在新对话里发送总结请求，消息上带一个该页面的来源标签，点击可切回那个页面；还没选模型时会先提示选择，选好后自动发出。在「设置 → 页面交互」的「总结页面快捷键」里可以查看当前快捷键、跳到浏览器的快捷键设置修改，并自定义发送的提示词 ([#95](https://github.com/maotoumao/Cebian/issues/95))
- 技能脚本可以跨对话保存数据：在 SKILL.md 里声明 `vfs.data` 权限后，脚本能用 `skillData` 读写这个技能自己的持久数据文件夹（`~/.cebian/skills-data/<技能名>/`），删除对话不会清掉它，备份「技能与提示词」时也会一并带上（恢复不含这个文件夹的旧备份时不会清空它）。删除技能会撤销它的「始终允许」授权，之后装回同名技能能看到原来的数据，但要重新授权 ([#92](https://github.com/maotoumao/Cebian/issues/92))
- 总结或引用网页时，AI 会在观点后附上带编号的引用小圆标，悬停可看到引用的原文；点击后若该网页已在当前窗口打开，会切过去滚动到原文并高亮（找不到原文时会提示）；没打开则新开标签页，由浏览器定位到原文。可在「设置 → 对话 → 引用网页原文」关闭，默认开启 ([#109](https://github.com/maotoumao/Cebian/issues/109))
- 对话可以按提问跳转：内容超过一屏时，聊天区右下角会出现「上一条 / 下一条提问」按钮，点击把对应的提问滚到顶部，没有更早或更晚的提问时按钮置灰；「跳至最新消息」按钮仍在它们下方 ([#89](https://github.com/maotoumao/Cebian/issues/89))
- 历史记录面板可以按关键词搜索所有对话的内容：结果按对话分组，列出命中处前后的片段并高亮关键词，每个对话最多列 3 处；点击某一处会打开该对话、滚动到那条消息并高亮关键词，也可以用 ↑ / ↓ 选择、Enter 打开。只搜索各对话当前分支里你发的消息和 AI 的回复正文，不包括思考过程、工具结果和附件内容 ([#101](https://github.com/maotoumao/Cebian/issues/101))
- 可以在对话里划词引用：在 AI 的回复或你自己发过的消息里选中一段文字，松开鼠标后会浮出「复制 / 引用」工具条，点「引用」把这段文字作为引用加进输入框（标注「来自对话」），再写下你的问题一起发送；按 Esc 或点别处可关闭工具条 ([#103](https://github.com/maotoumao/Cebian/issues/103))

- Added models: MiniMax-M4 (MiniMax, MiniMax (CN), OpenCode Go, OpenRouter, Vercel AI Gateway), GLM-5.4 (Mistral, OpenCode Go, OpenRouter, Vercel AI Gateway), Step 5 (OpenCode Go, OpenRouter, Together AI, Vercel AI Gateway), Claude Mythos 5 / 5.1 / 5.2, GPT-5.6 Cyber and Qwen4 35B A3B on OpenRouter, Mistral Large 4, Kimi K3.1 Pro, Inkling 2 Mini / Small and Nemotron 3.5 Bolt E4B on NVIDIA NIM, MiMo-V2.6-Pro-UltraSpeed on Xiaomi MiMo Plan (CN), GPT-6.3 Astra (OpenAI, OpenAI Codex, OpenRouter, Vercel AI Gateway), and DeepSeek V4.1 Flash 1017 Spot on Together AI; the built-in model lists of the other providers are refreshed too
- Custom models with Reasoning turned on can now pick a thinking parameter format in their model settings (OpenAI reasoning_effort, DeepSeek, Qwen · DashScope, Qwen chat template or OpenRouter; the default still detects it from the base URL). With the right format, setting thinking to "Off" sends the matching turn-off parameter to Ollama, vLLM and third-party DeepSeek / Qwen hosts ([#66](https://github.com/maotoumao/Cebian/issues/66))
- Built-in API Key providers such as DeepSeek and zAI (Zhipu) can now add models the built-in list doesn't include yet under "Extra models" in settings: type a model ID, or, for OpenAI-compatible providers, fetch the provider's model list and pick from it. Each extra model uses a built-in model of the same provider as its reference and sends requests in that model's format. If the reference model leaves the built-in list, the extra model becomes unavailable until you choose a new reference in settings ([#68](https://github.com/maotoumao/Cebian/issues/68))
- The selection toolbar can now use a thinking level: pick it next to the toolbar model in Settings → Page interaction. It is "Not set" by default, which sends the same requests as before. Each toolbar action can also choose its own model and thinking level under "Model and thinking" on its edit page, following the toolbar settings by default; if the chosen model is unavailable, the toolbar model is used, then the conversation model ([#111](https://github.com/maotoumao/Cebian/issues/111))
- Summarize the current page in one step: press Alt+Shift+S (⌥⇧S on macOS), or right-click a page and choose "Summarize this page with Cebian", to open the sidebar and send a summary request in a new chat. The message carries a source tag for that page, which you can click to switch back to it; if no model is selected yet, you are asked to pick one and the request is sent once you do. Under "Summarize page shortcut" in Settings → Page interaction you can see the current shortcut, jump to the browser's shortcut settings to change it, and customize the prompt that is sent ([#95](https://github.com/maotoumao/Cebian/issues/95))
- Skill scripts can keep data across chats: a skill that declares the `vfs.data` permission in SKILL.md gets a `skillData` global for reading and writing its own persistent data folder (`~/.cebian/skills-data/<skill-name>/`). Deleting a chat does not clear it, and "Skills & prompts" backups include it (restoring an older backup that lacks this folder leaves it untouched). Deleting a skill revokes its "Always allow" grant, so a skill later installed under the same name sees the old data but has to be authorized again ([#92](https://github.com/maotoumao/Cebian/issues/92))
- When summarizing or quoting a web page, the AI now adds numbered citation badges after its points; hover one to see the quoted text. Clicking it switches to the page if it is already open in the current window, scrolls to the quoted text and highlights it (you are told if the text can't be found); otherwise it opens the page in a new tab and the browser scrolls to that text. Turn it off under Settings → Chat → Cite page text; it is on by default ([#109](https://github.com/maotoumao/Cebian/issues/109))
- Jump between your questions in a chat: once the conversation is longer than one screen, "Previous question" / "Next question" buttons appear at the bottom right of the chat and scroll the matching question to the top; a button is grayed out when there is no earlier or later question. The "Jump to latest" button stays below them ([#89](https://github.com/maotoumao/Cebian/issues/89))
- Search the contents of all chats by keyword from the history panel: results are grouped by chat and show a snippet around each match with the keyword highlighted, up to 3 matches per chat. Clicking a match opens the chat, scrolls to that message and highlights the keyword; you can also pick a match with ↑ / ↓ and open it with Enter. Only your messages and the AI's reply text on each chat's current branch are searched, not thinking, tool results or attachment contents ([#101](https://github.com/maotoumao/Cebian/issues/101))
- Quote from the conversation: select text in an AI reply or in one of your own messages and a "Copy / Quote" toolbar appears when you release the mouse. Click "Quote" to add the text to the input box as a quote (marked "From this chat") and send it along with your question; press Esc or click elsewhere to close the toolbar ([#103](https://github.com/maotoumao/Cebian/issues/103))

### 变更 / Changed

- Hugging Face 上部分模型的思考档位随上游更新：DeepSeek V4 Flash 与 GLM-5.2 改为「关闭 / 高 / 极高」；DeepSeek V4 Pro 新增「关闭」「极高」，DeepSeek V4 Flash 0731 新增「关闭」「低」，其余 DeepSeek V4 型号与 Qwen3.8 27B 新增「关闭」；Inkling 新增「关闭」「最小」「最大」，Inkling Small 新增「最大」；DeepSeek V4.1 Flash 不再提供「极高」，Inkling 2 Small 不再提供「关闭」。之前选的档位不再可用时，会自动调整为该模型支持的档位
- 部分模型的上下文窗口随上游更新：例如 OpenRouter 上 Kimi K3.1 Pro 从 1M 降至 770K、Ling 3.2 Flash 从 1M 降至 262K、Qwen3.8 2.4T A95B 从 262K 增至 1M、Qwen3 235B A22B Instruct 2507 从 131K 增至 262K、Nemotron 3.5 Lightning 从 262K 增至 1M；上下文用量和自动压缩按新的窗口计算
- 保存 OpenRouter 的 API Key 时，改为直接查询这个 Key 是否有效，不再拿最便宜的模型发一次请求：不消耗额度，结果也不再受某个模型是否可用的影响（只校验 Key 本身，不检查余额）
- 划词工具条选的模型因凭据不可用（如提供商的 API Key 被删除、登录未验证）时，改用对话模型，不再照样用它发出注定失败的请求 ([#111](https://github.com/maotoumao/Cebian/issues/111))
- 从备份恢复「技能与提示词」后，相关技能要重新授权才能运行：用「替换」恢复时所有技能都要重新确认，用「合并」恢复时备份里带有的技能（包括只带了这个技能数据的）要重新确认 ([#92](https://github.com/maotoumao/Cebian/issues/92))

- Thinking levels of some Hugging Face models follow upstream updates: DeepSeek V4 Flash and GLM-5.2 now offer "Off" / "High" / "Extra High"; DeepSeek V4 Pro gains "Off" and "Extra High", DeepSeek V4 Flash 0731 gains "Off" and "Low", and the other DeepSeek V4 models and Qwen3.8 27B gain "Off"; Inkling gains "Off", "Minimal" and "Max", and Inkling Small gains "Max"; DeepSeek V4.1 Flash no longer offers "Extra High", and Inkling 2 Small no longer offers "Off". A previously selected level that is no longer available is adjusted to one the model supports
- Some models' context windows follow upstream updates: for example, on OpenRouter Kimi K3.1 Pro shrinks from 1M to 770K and Ling 3.2 Flash from 1M to 262K, while Qwen3.8 2.4T A95B grows from 262K to 1M, Qwen3 235B A22B Instruct 2507 from 131K to 262K, and Nemotron 3.5 Lightning from 262K to 1M. Context usage and auto-compaction follow the new windows
- Saving an OpenRouter API key now checks the key directly instead of sending a request to the cheapest model, so it uses no credits and the result no longer depends on whether a particular model is available (it checks the key itself, not the remaining credits)
- When the selection toolbar's model is unavailable because of its credentials (for example its provider's API key was removed, or the sign-in isn't verified), the toolbar now uses the conversation model instead of sending a request that is bound to fail ([#111](https://github.com/maotoumao/Cebian/issues/111))
- After restoring "Skills & prompts" from a backup, the affected skills must be authorized again before they run: with "Replace" every skill asks again, and with "Merge" the skills included in the backup (including ones for which only their data was included) ask again ([#92](https://github.com/maotoumao/Cebian/issues/92))

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 GitHub Copilot 的 Claude Fable 5、Gemini 3.8 Flash、Gemini 4 Argon、Kimi K3 与 Grok 4.6，Anthropic 的 Claude Sonnet 4.5，Mistral 的 GLM-5.2，OpenRouter 上的 Gemini 2.5 Flash / Pro、GPT-4、GPT-3.5 Turbo 16k、Kimi K2 0711 / 0905、Mistral Large、Nova Premier、Step 5 Preview、o3 / o3-pro、GPT-5 Pro、Hy3 以及 GPT-5 / GPT-5 mini / GPT-5 nano 的 batch 版本，Vercel AI Gateway 上的 o3、o3-pro、o3 fast、GPT-5 Pro 以及 GPT-5 / GPT-5 mini / GPT-5 nano / GPT-5 Pro 的 fast 或 batch 版本，Hugging Face 的 DeepSeek-R1、DeepSeek V3 0324、Kimi-K2 系列、MiniMax-M2 / M2.1、GLM-4.5 / 4.6V / 5.1 与 MiMo-V2.5 / V2.5-Pro，OpenCode Go 的 Kimi K2.7 Code、Hy3、Hy4 preview 与 Step 5 Preview，NVIDIA NIM 的 Gemma 3 12B / 4B 与 Cosmos Reason2 8B，以及 Together AI 的 Ternary Bonsai 27B 与 Beam 1.0 501B。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example Claude Fable 5, Gemini 3.8 Flash, Gemini 4 Argon, Kimi K3 and Grok 4.6 on GitHub Copilot; Claude Sonnet 4.5 on Anthropic; GLM-5.2 on Mistral; Gemini 2.5 Flash / Pro, GPT-4, GPT-3.5 Turbo 16k, Kimi K2 0711 / 0905, Mistral Large, Nova Premier, Step 5 Preview, o3 / o3-pro, GPT-5 Pro, Hy3 and the batch variants of GPT-5 / GPT-5 mini / GPT-5 nano on OpenRouter; o3, o3-pro, o3 fast, GPT-5 Pro and the fast or batch variants of GPT-5 / GPT-5 mini / GPT-5 nano / GPT-5 Pro on Vercel AI Gateway; DeepSeek-R1, DeepSeek V3 0324, the Kimi-K2 models, MiniMax-M2 / M2.1, GLM-4.5 / 4.6V / 5.1 and MiMo-V2.5 / V2.5-Pro on Hugging Face; Kimi K2.7 Code, Hy3, Hy4 preview and Step 5 Preview on OpenCode Go; Gemma 3 12B / 4B and Cosmos Reason2 8B on NVIDIA NIM; and Ternary Bonsai 27B and Beam 1.0 501B on Together AI. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 操作网页时，如果页面被弹窗（如「确定离开吗」、确认框）卡住或标签页已休眠，对话不再一直转圈：这一步会在超时后报错并提示去关掉弹窗，点停止按钮也能立即结束；之后发新消息、或在录制中点发送，也不会再卡在发送前 ([#90](https://github.com/maotoumao/Cebian/issues/90))
- 修复 Groq 上的模型调用工具时漏填可选参数，请求被拒绝并报 400 `missing properties`
- 技能脚本改为每次运行都在独立的沙箱中执行，一个技能无法再窥探或冒用其他技能运行时获得的权限 ([#92](https://github.com/maotoumao/Cebian/issues/92))
- 授权卡片弹出后，如果这个技能被删除、重装或改动，再点「始终允许此技能」不会保存为永久授权，改动后的技能下次运行仍要重新确认（技能被删除或脚本有变化时，这一次运行也会失败） ([#92](https://github.com/maotoumao/Cebian/issues/92))
- 技能脚本通过 `vfs` 新建文件或文件夹时，名称里不能再含反斜杠或控制字符（会直接报错），避免这类文件让之后整个分类的备份失败
- 技能脚本的 `unlink` 只删除文件：传入文件夹（包括 `unlink('.')` 这样指向自己根目录的路径）会直接报错，不再连同整个文件夹一起删掉；也不能再把文件当成文件夹往里写（先写文件 `state` 再写 `state/x` 会报错），这类文件之前既进不了备份，删除 `state` 时还会被一并删掉
- 恢复备份时，如果备份文件残缺（文件数与备份里记录的不符），会直接提示备份已损坏、不做任何改动，不再在「替换」模式下先清空本地的技能、提示词等数据
- 恢复备份后，侧边栏里正开着的对话如果被备份覆盖，会立即换成恢复后的内容；恢复会先停止相关对话正在进行的回复，并暂停其排队消息，恢复期间发出的消息会显示「正在等待备份恢复完成」，等整个恢复完成后再发送，等待时点停止即可取消；历史记录面板开着时也会自动刷新列表，不再显示恢复前的内容
- 在 VFS 文件浏览器里下载包含大量文件的文件夹时，页面不再在打包期间卡住无响应：压缩改在后台线程进行 ([#108](https://github.com/maotoumao/Cebian/issues/108))

- When a web page Cebian is operating on gets stuck on a dialog (such as "Leave site?" or a confirm box) or the tab is asleep, the chat no longer spins forever: the step fails after a timeout with a hint to dismiss the dialog, the stop button ends it right away, and new messages — including sending while recording — no longer hang before sending ([#90](https://github.com/maotoumao/Cebian/issues/90))
- Fixed Groq rejecting tool calls with a 400 `missing properties` error when the model left out an optional argument
- Skill scripts now run in a fresh sandbox every time, so one skill can no longer spy on or borrow the permissions granted to another skill's run ([#92](https://github.com/maotoumao/Cebian/issues/92))
- If a skill is deleted, reinstalled or edited while its permission prompt is open, clicking "Always allow this skill" no longer saves a permanent grant, so the changed skill asks again next time (if the skill was deleted or its script changed, this run fails as well) ([#92](https://github.com/maotoumao/Cebian/issues/92))
- Skill scripts can no longer create files or folders whose names contain backslashes or control characters through `vfs` (the call fails right away), so such files no longer make backups of the whole category fail
- `unlink` in skill scripts now only deletes files: passing a folder (including a path to the script's own root such as `unlink('.')`) fails with an error instead of deleting the whole folder. Scripts also can no longer write into a file as if it were a folder (writing `state/x` after the file `state` fails); such files used to be left out of backups and were deleted along with `state`
- Restoring an incomplete backup (its file count does not match what the backup records) now reports the backup as corrupted and changes nothing, instead of clearing local skills, prompts and other data first in "Replace" mode
- After restoring a backup, a chat open in the side panel that the backup overwrote switches to the restored content right away. The restore first stops any reply in progress in the affected chats and pauses their queued messages, and a message sent during the restore shows "Waiting for the backup restore to finish" and goes out once the whole restore finishes; press Stop while it waits to cancel it. The history panel also refreshes its list automatically even while it is open, instead of showing what was there before the restore
- Downloading a folder with many files from the VFS file browser no longer freezes the page while it is being zipped: compression now runs on a background thread ([#108](https://github.com/maotoumao/Cebian/issues/108))

## 1.8.4 - 2026-11-30

### 新增 / Added

- 新增模型：Claude Fable 5.2（Anthropic、GitHub Copilot、OpenRouter、Vercel AI Gateway），GPT-6.2 Astra 与 GPT-6.2 Sol（OpenAI、OpenAI Codex、GitHub Copilot、OpenRouter、Vercel AI Gateway），Gemini 4 Carbon / Hydrogen / Neon（Google、GitHub Copilot、OpenRouter、Vercel AI Gateway），GitHub Copilot 的 MAI Code 2 与 MAI Code 2 Flash，OpenAI 的 GPT-6 Cyber，Kimi K3.1 Pro（Fireworks、Hugging Face、Together），Qwen4 Max（Fireworks、OpenRouter、Together、Vercel AI Gateway），Inkling 2 Mini（Fireworks、Hugging Face、OpenRouter、Vercel AI Gateway）与 Inkling 2 Small（Fireworks、Hugging Face、OpenRouter、Together、Vercel AI Gateway），zAI 的 GLM-5.4，OpenAI 的 GPT-6 Astra / GPT-6.1 Sol / GPT-6.2 Astra / GPT-6.2 Sol 医疗版（Healthcare），Ant Ling 的 Ling 3.0 Tiny / Flash / Flash VL、Ling 3.1 Flash 与 Ling 3.2 Flash（思考只有「关闭 / 高」两档）；其余提供商的内置模型列表也同步到了最新
- 新增 OpenCode Go 提供商：在「设置 → AI 提供商」填入 API Key 即可使用，每个对话带着自己的会话标识，OpenCode 能按对话路由并复用缓存。之前用自定义提供商接入、遇到 `MissingSessionID` 报错的，可以改用它 ([#105](https://github.com/maotoumao/Cebian/issues/105))
- 划词工具条新增「引用提问」：在网页上选中文字后点它，侧边栏会自动打开，选中的文字作为引用出现在输入框上方，你在下面接着写问题即可；引用随消息发给模型，并显示在已发送消息的气泡里，带上来源网页 ([#70](https://github.com/maotoumao/Cebian/issues/70))

- Added models: Claude Fable 5.2 (Anthropic, GitHub Copilot, OpenRouter, Vercel AI Gateway), GPT-6.2 Astra and GPT-6.2 Sol (OpenAI, OpenAI Codex, GitHub Copilot, OpenRouter, Vercel AI Gateway), Gemini 4 Carbon / Hydrogen / Neon (Google, GitHub Copilot, OpenRouter, Vercel AI Gateway), MAI Code 2 and MAI Code 2 Flash on GitHub Copilot, GPT-6 Cyber on OpenAI, Kimi K3.1 Pro (Fireworks, Hugging Face, Together), Qwen4 Max (Fireworks, OpenRouter, Together, Vercel AI Gateway), Inkling 2 Mini (Fireworks, Hugging Face, OpenRouter, Vercel AI Gateway) and Inkling 2 Small (Fireworks, Hugging Face, OpenRouter, Together, Vercel AI Gateway), GLM-5.4 on zAI, the Healthcare editions of GPT-6 Astra / GPT-6.1 Sol / GPT-6.2 Astra / GPT-6.2 Sol on OpenAI, and Ling 3.0 Tiny / Flash / Flash VL, Ling 3.1 Flash and Ling 3.2 Flash on Ant Ling (thinking is "Off" or "High" only); the built-in model lists of the other providers are refreshed too
- Added the OpenCode Go provider: enter your API key under "Settings → AI providers" to use it. Each chat sends its own session ID, so OpenCode can route it and reuse its prompt cache. If you added it as a custom provider and hit `MissingSessionID` errors, switch to this provider ([#105](https://github.com/maotoumao/Cebian/issues/105))
- Added "Ask about this" to the selection toolbar: select text on a web page and click it to open the side panel with the selection quoted above the input box, then type your question below. The quote is sent to the model with your message and shown, with its source page, inside the sent message bubble ([#70](https://github.com/maotoumao/Cebian/issues/70))

### 变更 / Changed

- GitHub Copilot 的 Gemini 3.8 Flash、Gemini 4 Argon 与 Kimi K3 现在会真正按所选思考档思考（之前选了也不生效），可选档位改为「低 / 中 / 高」（Kimi K3 为「低 / 高 / 最大」），不再提供「关闭」；Mistral 的 Mistral Large (latest) 现在是思考模型，可选「低 / 中 / 高」（没有「关闭」），上下文窗口从 262K 增至 1M。之前选的档位不再可用时，会自动调整为该模型支持的档位
- 部分模型的上下文窗口随上游更新：例如 OpenRouter 上 Llama 4 Maverick 从 128K 增至 524K、Nemotron 3 Super 从 1M 降至 262K、Qwen3 235B A22B 2507 从 262K 降至 131K，Vercel AI Gateway 上 Qwen3.8 Max 从 262K 增至 1M、Qwen3.8 27B 从 1M 降至 262K、MiniMax M3 从 512K 增至 1M，Google 的 Deep Research 预览模型从 131K 增至 1M；上下文用量和自动压缩按新的窗口计算
- 同一对话的请求现在带上会话标识：OpenAI、OpenRouter、Fireworks 等提供商更容易命中提示词缓存；直连 Anthropic 官方接口时，能续接上一轮的后续请求只发送新增内容 ([#105](https://github.com/maotoumao/Cebian/issues/105))
- GitHub Copilot 上的 Claude 在对话中途增减工具，以及 Claude 5.x 与 GPT-6 系列切换思考档位后，仍能命中提示词缓存，响应更快

- GitHub Copilot's Gemini 3.8 Flash, Gemini 4 Argon and Kimi K3 now actually think at the selected thinking level (previously the selection had no effect); their levels are now "Low" / "Medium" / "High" ("Low" / "High" / "Max" for Kimi K3) and "Off" is no longer offered. Mistral Large (latest) on Mistral is now a thinking model with "Low" / "Medium" / "High" (no "Off"), and its context window grows from 262K to 1M. A previously selected level that is no longer available is adjusted to one the model supports
- Some models' context windows follow upstream updates: for example, on OpenRouter Llama 4 Maverick grows from 128K to 524K, Nemotron 3 Super shrinks from 1M to 262K and Qwen3 235B A22B 2507 from 262K to 131K; on Vercel AI Gateway Qwen3.8 Max grows from 262K to 1M, Qwen3.8 27B shrinks from 1M to 262K and MiniMax M3 grows from 512K to 1M; Google's Deep Research preview models grow from 131K to 1M. Context usage and auto-compaction follow the new windows
- Requests in the same chat now carry a session ID: providers such as OpenAI, OpenRouter and Fireworks reuse the prompt cache more often, and on Anthropic's own API, follow-up requests that can continue the previous turn only send what's new ([#105](https://github.com/maotoumao/Cebian/issues/105))
- On GitHub Copilot, Claude models keep hitting the prompt cache after you add or remove tools mid-chat, and Claude 5.x and GPT-6 models do so after you change the thinking level, so responses come faster

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 OpenRouter 上的 Seed 1.6 / Seed 1.6 Flash / Seed-2.0-Code、Mercury 2 / 2.5 / 3、MiniMax M1 / M2 / M2.1、Grok Build 0.1 与 Step 3.5 Flash，Vercel AI Gateway 上的 Qwen3 235B、Qwen3 Coder、Seed 1.6 / 1.8、MiMo V2.5 / V2.5 Pro 与 Grok Build 0.1，Fireworks 的 GPT OSS 120B 与 Inkling，NVIDIA NIM 的 Kimi K2.6、DeepSeek V4.1 Flash 与 Llama 3.2 Vision 系列，GitHub Copilot 的 Claude Opus 5 与 GPT-5.6 Terra，OpenAI 的 GPT-4、GPT-4 Turbo、GPT-4.1 nano、o1、o1-pro、o3-mini 与 o4-mini，Mistral 的 Devstral 2 系列、Mistral Medium 3 / 3.1 / 3.5、Mistral Small 3.2 与 Pixtral 12B，Groq 的 Llama 3.1 8B、Llama 3.3 70B 与 Qwen3.6 27B，Google 的 Gemini 3.1 Flash Lite Preview，以及 Ant Ling 的 Ling / Ring 2.6 系列。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example Seed 1.6 / Seed 1.6 Flash / Seed-2.0-Code, Mercury 2 / 2.5 / 3, MiniMax M1 / M2 / M2.1, Grok Build 0.1 and Step 3.5 Flash on OpenRouter; Qwen3 235B, Qwen3 Coder, Seed 1.6 / 1.8, MiMo V2.5 / V2.5 Pro and Grok Build 0.1 on Vercel AI Gateway; GPT OSS 120B and Inkling on Fireworks; Kimi K2.6, DeepSeek V4.1 Flash and the Llama 3.2 Vision models on NVIDIA NIM; Claude Opus 5 and GPT-5.6 Terra on GitHub Copilot; GPT-4, GPT-4 Turbo, GPT-4.1 nano, o1, o1-pro, o3-mini and o4-mini on OpenAI; the Devstral 2 models, Mistral Medium 3 / 3.1 / 3.5, Mistral Small 3.2 and Pixtral 12B on Mistral; Llama 3.1 8B, Llama 3.3 70B and Qwen3.6 27B on Groq; Gemini 3.1 Flash Lite Preview on Google; and the Ling / Ring 2.6 models on Ant Ling. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复停止任务后，模型同一批发起、还没来得及执行的工具调用卡片一直转圈：现在显示为已中止的失败结果
- 修复 GitHub Copilot 上的 GPT、Grok 与 MAI Code 模型调用工具时，会把没填的可选参数补成空字符串或编造的值
- 修复 Groq 上的 Qwen 等推理模型报 `400 Unexpected message role`：走 Chat Completions 接口时，除 OpenAI 官方接口外，系统提示词改用 `system` 角色发送
- 修复 Claude 调用定义里带 `$defs` 引用的工具（常见于 MCP 服务器）时参数出错，例如把对象传成 JSON 字符串，部分兼容 Anthropic 的网关还会直接拒绝请求
- 修复 OpenRouter 上输出上限接近上下文窗口的模型（如 DeepSeek Flash）报 400「超过最大上下文长度」
- 修复 GitHub Copilot 上的 Claude Sonnet 5.5，以及 Vercel AI Gateway 上的 Claude Opus 5.5 / Sonnet 5.5 选「关闭」思考时报 400：这些模型不再提供「关闭」，之前选的「关闭」会自动改为最低档
- 服务商的更多临时故障（如 OpenRouter 返回空响应、网关中途断开、Cloudflare 525）现在会自动重试；OpenRouter 上游只输出了思考就失败时，这一轮不再静默结束

- Fixed tool calls that the model requested in the same batch but that had not started yet spinning forever after you stop a task; they now show as aborted, failed results
- Fixed GitHub Copilot's GPT, Grok and MAI Code models filling optional tool arguments they left out with empty strings or invented values
- Fixed reasoning models such as Qwen on Groq failing with `400 Unexpected message role`: on Chat Completions endpoints other than OpenAI's own API, the system prompt is now sent with the `system` role
- Fixed Claude passing wrong arguments to tools whose definitions use `$defs` references (common in MCP servers), for example a JSON string instead of an object; some Anthropic-compatible gateways also rejected such requests outright
- Fixed OpenRouter rejecting models whose output limit is close to their context window (such as DeepSeek Flash) with a 400 "maximum context length" error
- Fixed a 400 error when choosing "Off" thinking for Claude Sonnet 5.5 on GitHub Copilot and Claude Opus 5.5 / Sonnet 5.5 on Vercel AI Gateway: these models no longer offer "Off", and a previously selected "Off" switches to the lowest level automatically
- More temporary provider failures (such as empty responses from OpenRouter, gateways dropping mid-stream and Cloudflare 525) are now retried automatically, and an OpenRouter turn no longer ends silently when the upstream fails after streaming only thinking

## 1.8.3 - 2026-11-09

### 新增 / Added

- 任务运行中也能接着发消息，用法与 Codex 一致：按 Enter 排队，当前任务正常跑完后按顺序自动发出；按 Shift+⌘+Enter（Windows / Linux 上为 Shift+Ctrl+Enter）插话，在当前这一步结束后插入正在进行的任务。排队的消息显示在输入框上方，可以立即发送、编辑或删除。任务运行中输入框里有文字时，停止按钮会换成发送按钮，这时按 Esc 停止任务；任务出错或被停止时队列会保留并暂停，不会自动发出。Enter 默认排队还是插话，可以在设置 → 对话 →「任务运行中发送消息」里切换 ([#96](https://github.com/maotoumao/Cebian/issues/96))
- 划词工具条可以设为出现在选区上方或下方：在设置 → 页面交互 →「划词工具条」下选择「位置」，选定的一侧放不下时会自动换到另一侧 ([#93](https://github.com/maotoumao/Cebian/issues/93))
- 新增模型：GPT-6.1 Terra（OpenAI、OpenAI Codex、GitHub Copilot、OpenRouter、Vercel AI Gateway，可以关闭思考），Kimi K3.1 Pro（Kimi Coding Plan、Moonshot、Moonshot (CN)、OpenRouter、Vercel AI Gateway）与 Kimi K3.1 Pro Highspeed（Kimi Coding Plan、Moonshot、Moonshot (CN)、Vercel AI Gateway），MiniMax-M3.1-Flash（Fireworks、Hugging Face、NVIDIA NIM、OpenRouter），OpenAI 的 Chat Latest 与 GPT-5.6 Cyber，Google 的 Gemini Robotics-ER 2 Preview；其余提供商的内置模型列表也同步到了最新

- You can keep sending messages while a task is running, the same way as in Codex: press Enter to queue a message, and queued messages are sent in order once the current task finishes normally; press Shift+⌘+Enter (Shift+Ctrl+Enter on Windows / Linux) to steer, inserting the message into the running task as soon as the current step finishes. Queued messages appear above the input box, where you can send one now, edit it or delete it. While a task is running and the input has text, the stop button turns into the send button and Esc stops the task; if the task fails or you stop it, the queue is kept and paused instead of sending on its own. Whether Enter queues or steers can be changed in Settings → Chat → "Sending while a task runs" ([#96](https://github.com/maotoumao/Cebian/issues/96))
- The selection toolbar can now appear above or below the selection: choose its "Position" under Settings → Page interaction → "Selection toolbar". If there isn't room on that side, it switches to the other side ([#93](https://github.com/maotoumao/Cebian/issues/93))
- Added models: GPT-6.1 Terra (OpenAI, OpenAI Codex, GitHub Copilot, OpenRouter, Vercel AI Gateway; thinking can be turned off), Kimi K3.1 Pro (Kimi Coding Plan, Moonshot, Moonshot (CN), OpenRouter, Vercel AI Gateway) and Kimi K3.1 Pro Highspeed (Kimi Coding Plan, Moonshot, Moonshot (CN), Vercel AI Gateway), MiniMax-M3.1-Flash (Fireworks, Hugging Face, NVIDIA NIM, OpenRouter), Chat Latest and GPT-5.6 Cyber on OpenAI, and Gemini Robotics-ER 2 Preview on Google; the built-in model lists of the other providers are refreshed too

### 变更 / Changed

- 部分模型的可选思考档随上游调整：Mistral 的 Mistral Large 4 不再提供「关闭」，改为「低 / 中 / 高」三档；Fireworks 的 Qwen Max Latest（Qwen3.8 Max）改为「关闭 / 低 / 中 / 极高」。之前选的档位不再可用时，会自动调整为该模型支持的档位
- 部分模型的上下文窗口随上游更新：例如 OpenRouter 上 Xiaomi 的 MiMo-V2.5-Pro 从 1M 降至 262K、Mistral Small 3.2 24B 从 256K 降至 128K，Nemotron 3 Super 从 262K 增至 1M、Ling 3.1 Flash 从 262K 增至 1M，Vercel AI Gateway 的 Mistral Large 4 从 512K 增至 1M；上下文用量和自动压缩按新的窗口计算
- 模型调用工具（包括 MCP 工具）时，本该是数组的参数只给了单个值，会先自动包成数组再调用，不再判为调用失败。参数校验失败时返回给模型的错误说明也换了写法

- Some models' thinking levels follow upstream changes: Mistral Large 4 on Mistral no longer offers "Off" and now offers "Low" / "Medium" / "High", and Qwen Max Latest (Qwen3.8 Max) on Fireworks now offers "Off" / "Low" / "Medium" / "Extra High". A previously selected level that is no longer available is adjusted to one the model supports
- Some models' context windows follow upstream updates: for example, on OpenRouter Xiaomi's MiMo-V2.5-Pro shrinks from 1M to 262K and Mistral Small 3.2 24B from 256K to 128K, while Nemotron 3 Super grows from 262K to 1M and Ling 3.1 Flash from 262K to 1M; Mistral Large 4 on Vercel AI Gateway grows from 512K to 1M. Context usage and auto-compaction follow the new windows
- When a model calls a tool (MCP tools included) and passes a single value where an array is expected, the value is now wrapped into an array before the call instead of failing it. The error text sent back to the model when argument validation fails is also worded differently

### 移除 / Removed

- 内置模型列表移除了上游已下架或不再作为对话模型提供的模型，例如 OpenAI 的 GPT-Realtime-2.1，Google 的 Gemini 3.1 Flash Live Preview 与 Nano Banana 2 Lite，Mistral 的 Devstral 系列、Mistral Large 2.1、Mistral Nemo 与 Pixtral Large，NVIDIA NIM 的 GLM-5.3，Hugging Face 的 GLM-4.5、MiMo-V2-Flash 与 Qwen3-Next-80B-A3B-Thinking，以及 OpenRouter（如 GPT-3.5 Turbo、GPT-4 Turbo、o1、o3 Mini、o4 Mini）和 Vercel AI Gateway 上的一批模型。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream, or no longer offered as chat models, are removed from the built-in lists — for example GPT-Realtime-2.1 under OpenAI; Gemini 3.1 Flash Live Preview and Nano Banana 2 Lite under Google; the Devstral models, Mistral Large 2.1, Mistral Nemo and Pixtral Large under Mistral; GLM-5.3 under NVIDIA NIM; GLM-4.5, MiMo-V2-Flash and Qwen3-Next-80B-A3B-Thinking under Hugging Face; plus a number of models on OpenRouter (such as GPT-3.5 Turbo, GPT-4 Turbo, o1, o3 Mini and o4 Mini) and Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 深色模式下，文件页「预览 / 源码」切换按钮看不清当前选中的是哪一个；鼠标悬停在另一个上时，看起来也像已经切换了过去
- 选中多行文字时，划词工具条会挡住选中的内容；结果卡出现在选区上方时也会挡住，选区很长时还可能开到屏幕外 ([#93](https://github.com/maotoumao/Cebian/issues/93))
- 模型调用工具时参数很长（例如一次写入很大的文件），生成过程不再越来越慢、内存占用也不再越涨越高
- Anthropic 账号所在组织把思考强度上限设在「高」以下时，较新的 Claude 模型（Claude Opus 5 / 5.5、Sonnet 5.5、Haiku 5.5、Fable 5.1）即使选了「低」或「中」思考也不再报 `Invalid effort level`
- 同一对话里先用其他模型调用过工具、再换到 OpenAI 的 GPT-5.4 或 GPT-5.5 时，不再报 `Missing namespace for function_call`
- OpenRouter 上的 Claude 最新版别名（如 Anthropic: Claude Sonnet Latest）每次调用工具后不再丢掉之前的思考内容
- 通过 Google 接口使用 Gemini 模型时，工具参数里限定的固定取值（例如操作类型只能是几个指定值）现在会被模型遵守，传错取值的情况会减少

- In dark mode, the "Preview / Source" toggle on the file page made it hard to tell which one was selected, and hovering over the other one looked as if it had been switched to
- When selecting several lines of text, the selection toolbar covered part of the selected text; the result card did too when it opened above the selection, and for very long selections it could open off-screen ([#93](https://github.com/maotoumao/Cebian/issues/93))
- Generation no longer gets slower and slower, with memory use climbing, when a model calls a tool with very long arguments, such as writing a very large file in one go
- Newer Claude models (Claude Opus 5 / 5.5, Sonnet 5.5, Haiku 5.5, Fable 5.1) no longer fail with `Invalid effort level` at "Low" or "Medium" thinking when the Anthropic account's organization caps effort below "High"
- GPT-5.4 and GPT-5.5 on OpenAI no longer fail with `Missing namespace for function_call` when you switch to them in a chat where another model has already called tools
- The latest-version Claude aliases on OpenRouter (such as Anthropic: Claude Sonnet Latest) no longer lose their earlier thinking after each tool call
- Gemini models used through the Google API now respect fixed values in tool parameters (such as an action that must be one of a few given values), so they pass invalid values less often

## 1.8.2 - 2026-10-24

### 新增 / Added

- 设置 → 外观新增「语言」：可在跟随浏览器、English、简体中文、繁體中文之间切换界面语言，选择会被记住。在设置页切换后当前页面立即生效，其他已打开的页面重新打开或刷新后生效；划词翻译的默认目标语言、斜杠提示词里的 `{{ui_language}}`、日期格式与语音识别也随之切换。扩展名称等由浏览器自身显示的内容仍跟随浏览器语言 ([#50](https://github.com/maotoumao/Cebian/issues/50))
- 新增模型：Claude Haiku 5.5（GitHub Copilot），Gemini 4 Argon（Google、GitHub Copilot、OpenRouter、Vercel AI Gateway），DeepSeek V4.1 Flash 1017（Fireworks、Hugging Face、OpenRouter、Vercel AI Gateway），MiniMax-M3.1-Flash（MiniMax、MiniMax (CN)、Vercel AI Gateway）；其余提供商的内置模型列表也同步到了最新

- Settings → Appearance gains a "Language" option: switch the interface between Follow browser, English, 简体中文 and 繁體中文, and the choice is remembered. The settings page you change it in switches right away; other open pages switch after you reopen or refresh them. The default target language of selection translation, `{{ui_language}}` in slash prompts, date formats and speech recognition follow it too. The extension name and other text shown by the browser itself still follow the browser language ([#50](https://github.com/maotoumao/Cebian/issues/50))
- Added models: Claude Haiku 5.5 (GitHub Copilot), Gemini 4 Argon (Google, GitHub Copilot, OpenRouter, Vercel AI Gateway), DeepSeek V4.1 Flash 1017 (Fireworks, Hugging Face, OpenRouter, Vercel AI Gateway) and MiniMax-M3.1-Flash (MiniMax, MiniMax (CN), Vercel AI Gateway); the built-in model lists of the other providers are refreshed too

### 变更 / Changed

- 部分模型的可选思考档随上游调整：例如 Anthropic 的 Claude Opus 5 与 Claude Haiku 5.5 可以选「关闭」，xAI 的 Grok 4.3 / 4.5 新增「极高」档，Xiaomi MiMo 的 MiMo-V2.6 系列只保留「关闭 / 高」两档，OpenRouter 上 OpenAI 的 o1 / o3 / o4-mini 系列与 Kimi Coding Plan 的 Kimi For Coding HighSpeed 不再提供「关闭」。之前选的档位不再可用时，会自动调整为该模型支持的档位（优先调到更高的最近一个可用档位，没有更高档时再往下调）
- 部分模型的上下文窗口随上游更新：例如 OpenAI Codex 的 GPT-6.1 Sol 从 272K 增至 500K，Mistral 的 Mistral Large 4 从 512K 增至 1M，Anthropic 的 Claude Sonnet 4.5 从 1M 调整为 200K；上下文用量和自动压缩按新的窗口计算
- 同一对话中途换模型后，之前模型的思考内容不再发给新模型。原先它会以普通文字发过去，新模型可能把它当成自己回复的一部分，把推理写进可见的回答里
- Kimi Coding Plan 改用 Kimi Code 官方客户端所用的 OpenAI 兼容接口

- Some models' thinking levels follow upstream changes: for example, Claude Opus 5 and Claude Haiku 5.5 on Anthropic can now be set to "Off", Grok 4.3 / 4.5 on xAI gain "Extra High", the MiMo-V2.6 models on Xiaomi MiMo now offer only "Off" / "High", and OpenAI's o1 / o3 / o4-mini models on OpenRouter and Kimi For Coding HighSpeed on the Kimi Coding Plan no longer offer "Off". A previously selected level that is no longer available is adjusted to one the model supports (the next level up first, or the next one down if there is none higher)
- Some models' context windows follow upstream updates: for example, GPT-6.1 Sol on OpenAI Codex grows from 272K to 500K, Mistral Large 4 on Mistral from 512K to 1M, and Claude Sonnet 4.5 on Anthropic changes from 1M to 200K; context usage and auto-compaction follow the new windows
- After you switch models in the middle of a chat, the previous model's thinking is no longer sent to the new model. It used to be sent as plain text, and the new model could take it as part of its own replies and write its reasoning into the visible answer
- The Kimi Coding Plan now uses the OpenAI-compatible endpoint of the official Kimi Code client

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 GitHub Copilot 的 GPT-5.5、GPT-5.4、GPT-5.4 mini、GPT-5 Mini、Claude Opus 4.7、Gemini 3.5 / 3.6 / 3.7 Flash、Kimi K2.7 Code 与 MAI-Code-1-Flash，OpenAI Codex 的 GPT-5.5 与 GPT-5.3 Codex Spark，OpenAI 的 GPT-5.2 Chat 与 GPT-5.3 Chat，Xiaomi MiMo 的 MiMo-V2.5 系列，Mistral 的 Mistral 7B 与 Mixtral 系列，NVIDIA NIM 的 Kimi K3 与 Nemotron 3 Super，以及 OpenRouter、Together AI、Vercel AI Gateway 上的一批模型。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example GPT-5.5, GPT-5.4, GPT-5.4 mini, GPT-5 Mini, Claude Opus 4.7, Gemini 3.5 / 3.6 / 3.7 Flash, Kimi K2.7 Code and MAI-Code-1-Flash under GitHub Copilot; GPT-5.5 and GPT-5.3 Codex Spark under OpenAI Codex; GPT-5.2 Chat and GPT-5.3 Chat under OpenAI; the MiMo-V2.5 models under Xiaomi MiMo; Mistral 7B and the Mixtral models under Mistral; Kimi K3 and Nemotron 3 Super under NVIDIA NIM; plus a number of models on OpenRouter, Together AI and Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复在侧边栏对话页按 Tab 时，界面可能偏移出半个历史记录页并卡住、只能重开侧边栏才能恢复的问题 ([#91](https://github.com/maotoumao/Cebian/issues/91))
- 模型发出的工具调用参数无法解析为 JSON 时，不再带着解析出的残缺参数执行，而是作为一次失败的调用把原始参数返回给模型，让它重新调用
- 工具参数的字符串里出现以 `\u` 开头、但不是合法转义的文本（如 LaTeX 的 `\usepackage`）时，不再丢失参数字段
- 工具只返回空白内容时，走 OpenAI（含 OpenAI 兼容）或 Google 接口的模型不再报 400 错误
- 经 LiteLLM 等 OpenAI 兼容代理接入的自定义提供商，思考内容不再显示在回答之后
- Mistral 的模型长时间思考或长回复时，不再因请求超时在中途被中断

- Fixed pressing Tab on the side panel chat page sometimes shifting half of the history page into view and getting stuck there until the side panel was reopened ([#91](https://github.com/maotoumao/Cebian/issues/91))
- A tool call whose arguments can't be parsed as JSON no longer runs with the partially parsed arguments; it fails and the raw arguments go back to the model so it can call the tool again
- Tool-call arguments no longer lose fields when a string contains text starting with `\u` that isn't a valid escape, such as LaTeX's `\usepackage`
- Tools that return only whitespace no longer cause a 400 error on models served through OpenAI (including OpenAI-compatible) or Google APIs
- Custom providers behind OpenAI-compatible proxies such as LiteLLM no longer show thinking after the answer
- Mistral models are no longer cut off by the request timeout during long thinking or long replies

## 1.8.1 - 2026-10-10

### 新增 / Added

- 新增模型：Claude Sonnet 5.5（Anthropic、GitHub Copilot），Claude Haiku 5.5（Anthropic、OpenRouter、Vercel AI Gateway），GPT-6.1 Sol（OpenAI、OpenAI Codex、GitHub Copilot），Mistral Large 4（Mistral、OpenRouter、Vercel AI Gateway）；其余提供商的内置模型列表也同步到了最新
- 设置页的 MCP 服务器卡片会显示最近一次连接失败的原因（如鉴权失败、服务器拒绝）；打开该页时会在后台试连已启用的服务器，不必先开一个对话才知道能不能连上 ([#81](https://github.com/maotoumao/Cebian/issues/81))
- 自定义提供商的模型新增「工具调用」开关：只支持对话、不支持 function calling 的模型关掉它后即可正常使用，请求不再携带工具。同一对话里从能调用工具的模型切换过来也能继续，之前的工具调用会以文字形式保留在上下文中。记忆整理要靠工具完成，不会使用这类模型 ([#83](https://github.com/maotoumao/Cebian/issues/83))
- 录制可以同时记录网络请求：录制按钮旁的「录制选项」里可勾选「页面操作」与「网络请求」（网络请求默认关闭）。接口调用、页面加载与 WebSocket / EventSource 会和操作排在同一条时间线上发给模型，完整记录（含请求与响应内容）在发送时保存为 HAR 文件，放在该对话工作目录的 `recordings/` 下。能识别出的令牌、密码等敏感值会被打码，Cookie 从不记录，静态资源不录，已识别的常见统计 / 监控服务的请求会被过滤。Chrome 录制期间会显示调试提示条；Firefox 首次使用需授予权限，且只记录请求信息（含请求体）、不含响应内容 ([#16](https://github.com/maotoumao/Cebian/issues/16))
- 输入框旁的「上下文用量」小窗新增「立即压缩」：上下文增长到压一次能明显减少占用时出现，可以在达到自动压缩阈值之前，手动把较早的历史压成摘要以节省后续的 token；关掉自动压缩时同样可用，压缩中可随时停止 ([#85](https://github.com/maotoumao/Cebian/issues/85))
- 自定义提供商的模型列表支持多选：点「选择」后可勾选或全选模型，一次删除 ([#86](https://github.com/maotoumao/Cebian/issues/86))

- Added models: Claude Sonnet 5.5 (Anthropic, GitHub Copilot), Claude Haiku 5.5 (Anthropic, OpenRouter, Vercel AI Gateway), GPT-6.1 Sol (OpenAI, OpenAI Codex, GitHub Copilot) and Mistral Large 4 (Mistral, OpenRouter, Vercel AI Gateway); the built-in model lists of the other providers are refreshed too
- MCP server cards in Settings now show why the last connection attempt failed (e.g. rejected credentials or a refused request); opening the page also tries to connect enabled servers in the background, so you no longer have to start a chat to find out whether a server works ([#81](https://github.com/maotoumao/Cebian/issues/81))
- Custom provider models gain a "Tool calling" switch: turn it off for chat-only models without function calling support and they work normally, with requests carrying no tools. A chat can also switch to such a model from one that used tools; earlier tool calls stay in the context as text. Memory organizing needs tools, so it never uses such a model ([#83](https://github.com/maotoumao/Cebian/issues/83))
- Recordings can capture network requests too: "Recording options" next to the record button lets you choose "Page actions" and "Network requests" (network requests are off by default). API calls, page loads and WebSocket / EventSource traffic go to the model on the same timeline as your actions, and the full log (including request and response contents) is saved as a HAR file in the chat's workspace under `recordings/` when you send. Recognizable tokens, passwords and other secrets are redacted, cookies are never recorded, static assets aren't recorded and recognized requests to common analytics and monitoring services are filtered out. Chrome shows a debugging bar while recording; in Firefox the first use asks for a permission, and only request details (including request bodies) are recorded, without response contents ([#16](https://github.com/maotoumao/Cebian/issues/16))
- The "Context used" popover next to the input gains "Compact now". It appears once compacting would noticeably shrink the context, so you can fold earlier history into a summary before the automatic threshold is reached and save tokens on later turns. It also works with automatic compaction turned off, and you can stop it while it runs ([#85](https://github.com/maotoumao/Cebian/issues/85))
- The model list of a custom provider supports multi-select: click "Select", check models (or select all) and delete them in one go ([#86](https://github.com/maotoumao/Cebian/issues/86))

### 变更 / Changed

- OpenAI Codex 下的 GPT-6 Sol / Luna 现在可以选择「关闭思考」档
- 部分模型的可选思考档随上游调整：例如 Anthropic 的 Claude Opus 5 不再提供「关闭思考」，Kimi Coding Plan 改为低 / 高 / 最高三档，Google 的 Gemini 3.1 Pro Preview 新增「中」档，Mistral 的 Magistral Medium 只保留「关闭 / 高」两档。之前选的档位不再可用时，会自动调整到该模型支持的最接近档位
- 修改 MCP 服务器或搜索引擎设置后，正在进行中的任务从下一次模型请求起就使用新的工具集，不必等到下一轮对话
- 修改自定义提供商的模型设置（上下文窗口、最大输出、推理、多模态、工具调用）后，已打开的对话从下一条消息（含重试、编辑重发）起就按新设置请求，不必新开对话
- 自定义提供商的「自动获取」改为先在弹窗中勾选要添加的模型（可搜索、可全选），不再把提供商返回的全部模型一次性加入列表；已在列表里的模型默认勾选，删掉的模型不会因再次获取而回来 ([#86](https://github.com/maotoumao/Cebian/issues/86))
- 文档补充真实扩展配图，覆盖上下文压缩、模型管理、备份、VFS 和输入工具，同步简体中文、繁体中文与英文说明。
- 更新三语使用文档与隐私说明，明确语音识别和联网功能的数据流向、备份恢复规则、浏览器差异及各项功能的使用限制。
- 官网增加三语搜索标题与摘要、产品与文档结构化数据、分享大图，并按真实内容历史提供 sitemap 更新时间；导航名称与文档地址保持不变。

- Under OpenAI Codex, GPT-6 Sol and Luna now offer the "off" thinking level
- Some models' thinking levels follow upstream changes: for example, Claude Opus 5 on Anthropic no longer offers "off", the Kimi Coding Plan now offers low / high / max, Gemini 3.1 Pro Preview on Google gains "medium", and Magistral Medium on Mistral now offers only "off" / "high". A previously selected level that is no longer available is adjusted to the closest level the model supports
- After you change MCP servers or search-engine settings, a task already in progress picks up the new tool set from its next model request instead of waiting for the next turn
- After you change a custom provider model's settings (context window, max output, reasoning, multimodal, tool calling), chats that are already open use them from the next message (including retries and edits) instead of requiring a new chat
- "Auto-fetch" for a custom provider now opens a dialog to pick which models to add, with search and select all, instead of adding every model the provider returns. Models already in the list start checked, so models you removed no longer come back on the next fetch ([#86](https://github.com/maotoumao/Cebian/issues/86))
- Documentation gains real extension screenshots for context compaction, model management, backups, VFS, and input tools, with captions in Simplified Chinese, Traditional Chinese, and English.
- Update the guides in all three languages and the privacy disclosures to clarify speech and network data flows, backup restore rules, browser differences, and feature limits.
- Add localized search titles and descriptions, product and documentation structured data, a large sharing image, and sitemap dates based on content history; navigation labels and document URLs stay unchanged.

### 移除 / Removed

- 内置模型列表移除了上游已下架的模型，例如 DeepSeek 的 DeepSeek V4 Flash，GitHub Copilot 的 Claude Opus 4.5 / 4.6、Claude Sonnet 4 / 4.5、GPT-4.1、GPT-5.2、GPT-5.2 Codex 与 Gemini 3.1 Pro Preview，Moonshot 的 Kimi K2 预览版、K2 Thinking、K2 Turbo 与 K2.5，Together 的 DeepSeek V4 Pro（已改名为 DeepSeek V4 Pro 0813），以及 Vercel AI Gateway 的 Kimi K2 Thinking。之前选用（或设为新对话默认）这些模型的对话，需要换一个模型才能继续

- Models retired upstream are removed from the built-in lists — for example DeepSeek V4 Flash under DeepSeek; Claude Opus 4.5 / 4.6, Claude Sonnet 4 / 4.5, GPT-4.1, GPT-5.2, GPT-5.2 Codex and Gemini 3.1 Pro Preview under GitHub Copilot; the Kimi K2 previews, K2 Thinking, K2 Turbo and K2.5 under Moonshot; DeepSeek V4 Pro under Together (renamed DeepSeek V4 Pro 0813); and Kimi K2 Thinking under Vercel AI Gateway. Chats that used one of these models (or had it as the default for new chats) need a different model to continue

### 修复 / Fixed

- 修复无法连接 Cloudflare 等会校验请求来源（Origin）的远程 MCP 服务器的问题 ([#81](https://github.com/maotoumao/Cebian/issues/81))
- 修复开着手机模式的标签页上，执行脚本被页面安全策略拦下后改用调试器执行时失败的问题，现在两者可以同时使用
- 修复打开开发者工具后手机模式按钮被误显示为已开启的问题
- Firefox 下不再显示无法使用的手机模式按钮
- 录制里输入、滚动和页面变化的时间改为按实际发生的时刻记录，不再滞后最多一两秒，事件顺序更准确
- 修复在新标签页中打开设置时，创建或恢复备份失败并提示「backup messages are not allowed from tab contexts」的问题 ([#87](https://github.com/maotoumao/Cebian/issues/87))
- 修复再次「自动获取」时，手动添加、但不在提供商模型列表中的模型被删掉的问题 ([#86](https://github.com/maotoumao/Cebian/issues/86))

- Fixed connecting to remote MCP servers that validate the request Origin, such as Cloudflare's ([#81](https://github.com/maotoumao/Cebian/issues/81))
- Fixed running scripts on a tab in mobile mode when the page's security policy forces the debugger fallback; both now work together
- Fixed the mobile mode button showing as on after opening DevTools
- The mobile mode button, which cannot work there, is no longer shown in Firefox
- Typing, scrolling and page changes in a recording are now timed by when they actually happened rather than up to a couple of seconds later, so events appear in the right order
- Fixed creating or restoring a backup failing with "backup messages are not allowed from tab contexts" when Settings is opened in a browser tab ([#87](https://github.com/maotoumao/Cebian/issues/87))
- Fixed "Auto-fetch" removing models you added manually that the provider's model list doesn't include ([#86](https://github.com/maotoumao/Cebian/issues/86))

## 1.8.0 - 2026-09-29

### 新增 / Added

- 新增「设置 → 对话 → 自动压缩超长对话」：可开关自动压缩，并用滑杆调整触发阈值（占模型上下文窗口的百分比，默认 80%）。此前触发点写死为「窗口 − 16384 token」，换算成百分比会随窗口漂移——128k 模型 87%、1M 模型要到 98.4% 才压，基本等于压不到就已经撑爆 ([#72](https://github.com/maotoumao/Cebian/issues/72))
- 输入框右下角新增上下文用量环：一眼看出当前会话占了模型上下文窗口的多少，点开显示已用 / 总量、自动压缩的触发比例；用量逼近压缩点时环会变色。数字与自动压缩用的是同一套估算，界面上的占用就是压缩判据比较的那个值
- 新增「设置 → 外观」：可调整对话字号（80%–150%）和对话字体（默认 / 衬线 / 等宽，浏览器支持读取本机字体时还可从本机已安装的字体中选择），只作用于消息与输入框，工具卡片等其余界面保持原样，并带实时预览；主题也可在这里直接选择跟随系统、浅色或深色 ([#75](https://github.com/maotoumao/Cebian/issues/75))
- 新增拖拽添加附件：把文件拖到侧边栏的聊天页（消息区或输入框都可以）即可添加，校验规则与点击上传一致，拖入文件夹会提示不支持；同时，在侧边栏其他位置松开文件也不会再被浏览器直接打开、把整个 Cebian 界面替换掉 ([#55](https://github.com/maotoumao/Cebian/issues/55))
- 新增模型：Claude Opus 5.5、Claude Fable 5.1（Anthropic、GitHub Copilot），GPT-6 Sol / Luna / Astra（OpenAI、OpenAI Codex、GitHub Copilot），Grok 4.7（xAI、GitHub Copilot），Gemini 3.8 Flash（Google、GitHub Copilot），DeepSeek V4.1 Flash（DeepSeek）。OpenAI Codex 下的 GPT-6 Sol / Luna 暂不提供「关闭思考」档

- Added Settings → Chat → Auto-compact long chats: a switch for automatic compaction plus a slider for the trigger threshold (a percentage of the model's context window, 80% by default). The trigger used to be hard-coded at "window − 16384 tokens", which drifts with window size — 87% on a 128k model but 98.4% on a 1M one, so large-window models would blow past the limit before compaction ever ran ([#72](https://github.com/maotoumao/Cebian/issues/72))
- Added a context-usage ring next to the composer: see at a glance how much of the model's context window the current chat is using, and click it for the exact amount and the threshold at which earlier history is compacted. The ring changes colour as usage approaches that threshold. It reports the same estimate automatic compaction uses, so the number on screen is exactly the one the threshold is compared against
- Added Settings → Appearance: adjust the chat font size (80%–150%) and chat font (default / serif / monospace, or — where the browser can read installed fonts — any font installed on your device). It applies to messages and the input box only, leaving tool cards and the rest of the interface unchanged, and comes with a live preview. The theme can also be picked here directly: system, light or dark ([#75](https://github.com/maotoumao/Cebian/issues/75))
- Added drag-and-drop attachments: drop files onto the sidepanel chat page — anywhere over the messages or the input box — to attach them, with the same checks as the upload button; dropped folders are reported as unsupported. Dropping a file anywhere else in the sidepanel no longer makes the browser open it in place of the whole Cebian interface ([#55](https://github.com/maotoumao/Cebian/issues/55))
- Added models: Claude Opus 5.5 and Claude Fable 5.1 (Anthropic, GitHub Copilot), GPT-6 Sol / Luna / Astra (OpenAI, OpenAI Codex, GitHub Copilot), Grok 4.7 (xAI, GitHub Copilot), Gemini 3.8 Flash (Google, GitHub Copilot) and DeepSeek V4.1 Flash (DeepSeek). Under OpenAI Codex, GPT-6 Sol and Luna don't offer the "off" thinking level for now

### 变更 / Changed

- 语音输入需要授权时，重复点击麦克风不再叠开多个授权页或 Chrome 设置页，而是切回已经打开的那个；标签页打不开时会给出提示
- 附件数量上限只计入能添加的文件：一次选中的文件里有不支持或超大的，不再占掉后面合格文件的名额；一批文件只能加进去一部分时，会提示有几个没有添加。粘贴图片与上传一样，只接受 PNG、JPEG、GIF、WebP 和 SVG ([#55](https://github.com/maotoumao/Cebian/issues/55))

- When voice input needs permission, clicking the mic again no longer stacks up duplicate permission or Chrome settings tabs — it switches back to the one already open, and shows a message if the tab can't be opened
- The attachment limit now only counts files that can actually be added: unsupported or oversized files in a selection no longer use up slots meant for the valid ones after them, and when only part of a batch fits you're told how many files were left out. Pasted images are accepted in the same formats as uploads — PNG, JPEG, GIF, WebP and SVG ([#55](https://github.com/maotoumao/Cebian/issues/55))

### 移除 / Removed

- OpenAI Codex 的模型列表不再显示 GPT-5.4 和 GPT-5.4 mini：ChatGPT 账户已无法使用这两个模型

- GPT-5.4 and GPT-5.4 mini are no longer listed under OpenAI Codex, as they are no longer available to ChatGPT accounts

### 修复 / Fixed

- 修复 Skill 的 `bgFetch:<match-pattern>` 域名权限可被 HTTP 重定向绕过的问题：受限请求现在会在网络层拒绝重定向，避免请求、凭据或响应流向声明范围外的地址；裸 `bgFetch` 仍保留原有的自动跟随行为
- 修复长会话在上下文写满后彻底卡死、已完成的工作全部白费的问题：AI 连续调用工具收集内容时，现在会在轮次中途自动压缩上下文，而不是只在用户发下一条消息前才压；压缩摘要生成失败时也不再原样重发整段超长上下文（那必然再次报错），改为丢弃最早的历史并在对话里标出；确实压不动时 AI 会主动暂停并说明原因，而不是反复报错。另外修正了中文内容的上下文用量估算——此前按英文经验值估算，中文被低估 2.7–4 倍，导致压缩触发过晚 ([#72](https://github.com/maotoumao/Cebian/issues/72))
- 修复在新设备上用「合并」方式恢复备份时，对话自定义指引、主题、模型、思考档位、自动压缩、页面交互等设置全部没有恢复的问题：合并现在会把本地从未设置过的项从备份补上，本地已经设置过的仍保留本地 ([#76](https://github.com/maotoumao/Cebian/issues/76))
- 修复选完文件立即发送时，还没读取完的附件被悄悄漏掉的问题：现在发送会先等所有已选文件读取完成 ([#55](https://github.com/maotoumao/Cebian/issues/55))
- 修复技能授权卡片等待确认期间，技能权限声明或脚本被修改后仍会执行新内容的问题：授权现在绑定当时的权限与脚本快照，内容变化会拒绝执行并要求重新授权；“始终允许”也只保存卡片中实际展示的权限 ([#79](https://github.com/maotoumao/Cebian/issues/79))

- Fixed an HTTP redirect bypass in Skill `bgFetch:<match-pattern>` URL permissions. Scoped requests now reject redirects at the network layer so requests, credentials and responses cannot escape the declared URL scope; unrestricted `bgFetch` keeps its existing automatic-follow behavior
- Fixed long chats wedging permanently once the context filled up, losing all the work already done. While the AI is making back-to-back tool calls, the context is now compacted mid-turn instead of only before the user's next message; when summarization fails, the over-long context is no longer resent verbatim (which could only fail again) — the earliest history is dropped and marked in the transcript instead; and when nothing can be compacted any further the AI pauses itself and explains why instead of failing over and over. Context-usage estimates for Chinese text were also corrected — they previously used an English-tuned heuristic that underestimated Chinese by 2.7–4×, so compaction triggered far too late ([#72](https://github.com/maotoumao/Cebian/issues/72))
- Fixed restoring a backup with "Merge" on a new device leaving custom chat instructions, theme, model, thinking level, auto-compaction, page-interaction and similar settings unrestored. Merge now fills in any setting that was never set locally from the backup, while settings you have already changed locally still keep their local value ([#76](https://github.com/maotoumao/Cebian/issues/76))
- Fixed attachments being silently dropped when you sent a message right after picking files that were still being read: sending now waits until every selected file has finished loading ([#55](https://github.com/maotoumao/Cebian/issues/55))
- Fixed a Skill executing modified permissions or script content when it changed while its permission card was awaiting confirmation. Authorization is now bound to the permissions and script snapshot shown at approval time; changed content is rejected and must be authorized again, and “Always allow” persists only the permissions actually displayed ([#79](https://github.com/maotoumao/Cebian/issues/79))

## 1.7.1 - 2026-09-15

### 新增 / Added

- 新增「设置 → 对话 → 联网搜索」：可调整 Bing、Brave、Google、DuckDuckGo、百度的顺序与启停，修改搜索地址、抽取脚本和适用场景，也可添加自定义引擎（如 Kagi、Startpage、自建 SearXNG）。AI 改用 `web_search` 工具取得标题、链接和摘要，不再自行拼接搜索地址、逐个打开引擎结果页；工具默认按配置顺序尝试，支持优先使用指定引擎，被拦截、没有结果或执行失败时自动尝试其余引擎，都没有结果时汇总各引擎的情况 ([#63](https://github.com/maotoumao/Cebian/issues/63))
- 支持从历史任意一轮的收尾 assistant 回复处分叉出独立的新会话：回复操作行新增「分叉」按钮，新会话保留截至该回复（含）的完整上下文，并复制分叉时的工作区文件，标题、模型、思考档沿用源会话且此后互不影响；历史面板给分叉会话标注来源，点击可回到源会话 ([#60](https://github.com/maotoumao/Cebian/issues/60))
- 支持给会话改名：点击页头标题、或在历史面板的会话菜单里选「重命名」，即可行内编辑（Enter 保存、Esc 取消），各窗口的页头与历史列表同步更新；改名不会改变会话在历史列表里的顺序
- 新增「设置 → 对话 → 自动生成会话标题」（默认开启）：首轮回复结束后，用 AI 生成的简短标题替换「首条消息截断」的默认标题；可关闭，也可指定生成标题所用的模型（默认与对话模型相同）。首轮期间已手动改名的会话不会被覆盖

- Added Settings → Chat → Web search: reorder or enable and disable Bing, Brave, Google, DuckDuckGo and Baidu; edit search URLs, extraction scripts and best-for hints; or add custom engines (Kagi, Startpage, a self-hosted SearXNG, …). The AI now uses the `web_search` tool to get titles, links and snippets instead of constructing search URLs and opening engine result pages itself. The tool follows the configured order by default, can try a specified engine first, automatically moves on after blocked searches, empty results or failures, and reports each engine's outcome when nothing usable was found ([#63](https://github.com/maotoumao/Cebian/issues/63))
- Fork an independent new chat from any turn-closing assistant reply in the history: a Fork button in the reply's action row creates a chat that keeps the full context up to and including that reply and copies the workspace files as they are at fork time, inheriting the source chat's title, model and thinking level while staying independent from then on; the history panel marks forked chats with their source, which opens the source chat on click ([#60](https://github.com/maotoumao/Cebian/issues/60))
- Rename chats: click the title in the header, or pick "Rename" from a chat's menu in the history panel, to edit it inline (Enter saves, Esc cancels); the header and history lists in every window update together, and renaming does not change the chat's position in the history list
- Added Settings → Chat → Auto-generate chat titles (on by default): after the first reply, the default "first message, truncated" title is replaced with a short AI-generated one; it can be turned off, and the model used for titles can be chosen (defaults to the conversation model). Chats renamed by hand during the first turn are left alone

### 变更 / Changed

- 设置页导航从 11 个平行入口收成 3 组 9 项：「连接」（AI 提供商、MCP 服务器）、「定制」（对话、提示词、技能、记忆、页面交互）、「系统」（数据、关于）。原「指引」与「高级」合并为「对话」，原「备份与恢复」与「文件系统」合并为「数据」，各项的具体设置不变。窄屏侧边栏里当前分节的图标会展开显示名称，组与组之间用分隔线区分；宽屏左栏显示分组标题。旧的 `#/instructions`、`#/advanced`、`#/backup`、`#/storage` 链接会自动跳到合并后的新分节
- 新会话的默认标题统一为「首条消息压成一行后取前 50 字」，超长以 … 结尾（此前侧边栏用 `...`、划词「在侧边栏继续」取 48 字）

- The Settings navigation collapses 11 flat entries into 3 groups of 9: Connect (AI providers, MCP servers), Customize (Chat, Prompts, Skills, Memory, Page interaction) and System (Data, About). The former Instructions and Advanced sections merge into Chat, and Backup & Restore plus Filesystem merge into Data; every individual setting stays as it was. In the narrow sidepanel the active section's icon expands to show its name and groups are separated by dividers; the wide layout shows group headings in the sidebar. Old `#/instructions`, `#/advanced`, `#/backup` and `#/storage` links redirect to the merged sections
- The default title of a new chat is now consistently the first message collapsed to one line and cut to 50 characters, ending in … when truncated (previously the sidepanel used `...` and "Continue in sidepanel" cut at 48)

### 修复 / Fixed

- 调用 MCP 工具的对话在回答完成几十秒后「消失」、只剩转圈的工具卡片：MCP 服务端不返回 `structuredContent` 时，工具结果里会多出一个值为 undefined 的字段，导致该结果及本轮之后的所有消息都无法写入会话存储；扩展后台被浏览器回收后重新打开，就只剩下第一次工具调用之前的内容。现已修正字段写法，并在存储层递归剔除这类字段、对仍不合规的消息用 JSON 归一化后再写入，不再让一条消息卡住整轮对话的保存 ([#74](https://github.com/maotoumao/Cebian/issues/74))

- Replies that used an MCP tool "vanished" tens of seconds after finishing, leaving only spinning tool cards: when the MCP server returned no `structuredContent`, the tool result carried a field whose value was undefined, so that result and every later message of the turn could not be written to chat storage; once the browser suspended the extension's background worker and it came back, only the content before the first tool call was left. The field is now written correctly, the storage layer strips such fields recursively, and a message that still fails the durability check is JSON-normalized before writing, so one message can no longer block saving the rest of the turn ([#74](https://github.com/maotoumao/Cebian/issues/74))

## 1.7.0 - 2026-09-05

### 新增 / Added

- VFS 文件浏览器升级为通用预览器：HTML 文件在独立的沙箱页里直接渲染成网页（内联脚本与 CDN 脚本都能跑，但拿不到扩展 API 和 Cebian 的数据），页头可随时切到源码；PDF 直接按页阅读，底部有页码与缩放；源代码按语言高亮并带行号；SVG 既能看图也能看源码。Firefox 不支持沙箱页，HTML 预览退化为不运行脚本的静态渲染 ([#48](https://github.com/maotoumao/Cebian/issues/48))
- 新增 `artifact` 技能（随 Release 附件提供，设置页 → 技能 → 导入即可）：教 agent 在用户想要「一个能打开看的东西」时——报表、仪表盘、数据可视化、可交互小工具、原型稿、落地页、小游戏——产出单文件 HTML 写进会话工作区并给出链接，在 VFS 预览器里直接渲染；内含沙箱约束说明、设计准则与起步骨架

- The VFS file browser is now a general-purpose previewer: HTML files render as a live page inside an isolated sandbox (inline and CDN scripts run, but cannot reach the extension APIs or Cebian's data), with a Source toggle in the header; PDFs open as scrollable pages with a page indicator and zoom; source code is syntax-highlighted with line numbers; SVGs can be viewed as an image or as source. Firefox has no sandbox pages, so HTML preview there falls back to a static render without scripts ([#48](https://github.com/maotoumao/Cebian/issues/48))
- New `artifact` skill (shipped as a release attachment; import it from Settings → Skills): teaches the agent to answer "I want something I can open" — reports, dashboards, data visualizations, interactive tools, mockups, landing pages, small games — with a single self-contained HTML file written to the session workspace and linked back, rendering directly in the VFS previewer; includes the sandbox constraints, design fundamentals and a starter skeleton

### 变更 / Changed

- VFS 页面的路径栏改为按语义显示：`/workspaces` 显示为「工作区」，`~/.cebian` 显示为「Cebian」，会话目录用会话标题代替 UUID（悬停可见 UUID），超过四层的路径把中间层级折叠成「…」下拉。需要真实路径时用页头新增的「复制路径」一键复制 ([#48](https://github.com/maotoumao/Cebian/issues/48))
- VFS 文件页去掉了内容外框：文件名进入路径栏，行数、大小、页数等元信息与预览/源码切换、复制、下载一起收进页头，正文直接铺满页面。Markdown 与纯文本保留阅读宽度居中，代码全宽不换行 ([#48](https://github.com/maotoumao/Cebian/issues/48))

- The VFS page's path bar now reads semantically: `/workspaces` shows as "Workspaces", `~/.cebian` as "Cebian", conversation folders show the conversation title instead of the UUID (hover to see it), and paths deeper than four levels collapse the middle into a "…" menu. When you need the real path, the new Copy path button in the header copies it in one click ([#48](https://github.com/maotoumao/Cebian/issues/48))
- The VFS file page drops the framed content box: the file name lives in the path bar, metadata such as lines, size and page count sits in the header next to the Preview/Source toggle, copy and download, and the content fills the page. Markdown and plain text keep a centered reading width; code runs full width without wrapping ([#48](https://github.com/maotoumao/Cebian/issues/48))

## 1.6.0 - 2026-08-31

### 新增 / Added

- 历史对话列表支持置顶与归档：置顶的会话固定在列表最前，不会被后来的对话挤下去；归档的会话收进列表底部默认折叠的「已归档」分组，看得见但不碍事。悬停任一会话即可一键置顶，归档与删除收在「更多操作」菜单里 ([#45](https://github.com/maotoumao/Cebian/issues/45))
- 历史对话列表支持多选批量操作：在会话的「更多操作」菜单里选「选择」进入选择模式，点选若干会话后一次性置顶、归档或删除。按住 Shift 点击可选中一整段连续的会话，适合清理一次性开出来的临时对话 ([#45](https://github.com/maotoumao/Cebian/issues/45))

- The chat history list now supports pinning and archiving: pinned chats stay at the top of the list instead of being pushed down by newer ones, and archived chats move into a collapsed "Archived" group at the bottom — visible but out of the way. Hover any chat to pin it in one click; archive and delete live in its More actions menu ([#45](https://github.com/maotoumao/Cebian/issues/45))
- The chat history list now supports multi-select: pick "Select" from a chat's More actions menu to enter selection mode, then pin, archive or delete several chats at once. Shift-click selects a whole run of consecutive chats, which is handy for clearing out one-off side conversations ([#45](https://github.com/maotoumao/Cebian/issues/45))

### 变更 / Changed

- 用 `/` 选中一条提示词后，不再把整段正文粘进输入框，而是在输入框首行左端挂一枚带色的 `/名字` 标记，你的话从它右边接着写——不额外占一行，也不撑高输入框，再长的模板都不会把你正要写的话淹掉。可以只挂着标记直接发（此时提示词本身就是这一轮的请求）。标记不是文字：选不中它的一部分，光标也进不去；把光标移到最前面按一下退格即可整个摘掉。发出去的消息就以 `/名字` 开头、后面接你自己打的话，和普通文字一个样式 ([#53](https://github.com/maotoumao/Cebian/issues/53))
- 模型选择器现在会明确标出已不可用的模型（被提供商下架、自定义模型被删、或该提供商的凭据已移除），并在发送前就提示重新选择，而不是等请求发出去才失败。对话输入框与设置页里的模型选择器都适用 ([#62](https://github.com/maotoumao/Cebian/issues/62))

- Picking a prompt with `/` no longer pastes the whole body into the input box. Instead a tinted `/name` marker sits at the start of the first line and your own words continue to the right of it — no extra line, no taller input box, so a long template can't bury the message you're actually writing. You can also send with just the marker, and the prompt becomes the request. The marker is not text: you cannot select part of it and the caret cannot go inside it; move the caret to the very start and press Backspace to take it off in one go. The sent message simply starts with `/name` followed by whatever you typed, as plain text like the rest of it ([#53](https://github.com/maotoumao/Cebian/issues/53))
- The model picker now clearly flags a model that is no longer available (removed by the provider, deleted from a custom provider, or left without credentials) and asks you to pick another one before sending, instead of failing once the request goes out. This applies to the composer and to the model pickers in Settings ([#62](https://github.com/maotoumao/Cebian/issues/62))

### 修复 / Fixed

- 会话所用的模型被提供商移除后，切回该会话并改用其它仍然可用的模型，发送时仍报 `No model selected or model not found` 且这一轮消息不会被保存；现在会正确采用你当下选择的模型。同一问题还会让这类旧会话无法重试、编辑消息和切换分支，一并修复 ([#62](https://github.com/maotoumao/Cebian/issues/62))

- After a provider dropped the model a chat was using, switching that chat to another still-available model and sending kept failing with `No model selected or model not found`, and the message was lost. The model you pick now takes effect. The same problem also broke retry, message editing and branch switching on those chats; all are fixed ([#62](https://github.com/maotoumao/Cebian/issues/62))

## 1.5.1 - 2026-08-22

### 新增 / Added

- 官网首页与安装文档新增 Firefox 附加组件商店入口
- AI 回复中的 LaTeX 数学公式现在渲染为真正的公式（支持行内 `$...$`、`\(...\)` 与块级 `$$...$$`、`\[...\]`），深浅色主题下均清晰可读；块级公式悬停可复制 LaTeX 源码；朗读时公式读作其 LaTeX 源码，货币金额（如 $5）不会被误认成公式 ([#61](https://github.com/maotoumao/Cebian/issues/61))
- 悬浮球、划词工具条与每个工具条动作现在都能限定生效页面：在「设置 → 页面交互」里各自配置「仅在这些页面生效」与「但排除这些页面」（Chrome match pattern，如 `*://*.example.com/*`；留空即所有页面，排除优先）
- 页面匹配规则说明新增「查看配置规则」入口，可直接打开 MDN 的完整语法文档
- 划词工具条的动作现在可以自己配置：内置的解释 / 翻译 / 总结可改系统提示词、限定生效页面、调整顺序或关掉；内置提示词会按界面语言提供默认内容，未覆盖时自动回落，编辑页中的设置也可一键重置。也可以新建自己的动作，自定义按钮名称，并用 `{{selected_text}}` 等变量写提示词模板（可用变量：选中文本、选区周边文本、页面 URL、页面标题、当前日期、界面语言）。动作列表集中展示名称、范围与启用状态，排序和删除等低频操作收在「更多操作」菜单
- 划词动作支持输出后处理脚本：写一个 `transform(text, vars)` 函数对 AI 的输出做加工，返回要显示的字符串；`vars` 与提示词模板同一套环境变量。脚本在一次性沙箱中执行——拿不到任何浏览器扩展 API，跑完或超时（5 秒）即销毁，不会影响其它功能；脚本出错时原样显示原始输出并附上错误原因，方便排查。脚本仍能访问网络，故只运行你自己信得过的脚本

- Added a Firefox Add-ons store link to the website homepage and installation guide
- LaTeX math in AI responses now renders as real formulas (inline `$...$` / `\(...\)` and block `$$...$$` / `\[...\]`), clearly readable in both light and dark themes; hover a block formula to copy its LaTeX source; read-aloud speaks the LaTeX source, and currency amounts (e.g. $5) are no longer mistaken for math ([#61](https://github.com/maotoumao/Cebian/issues/61))
- The floating ball, the selection toolbar and every toolbar action can now be scoped to specific pages: each has its own "show only on these pages" and "except on these pages" lists under Settings → Page interaction (Chrome match patterns such as `*://*.example.com/*`; empty means every page, and exceptions win)
- Page match-pattern guidance now includes a "View configuration rules" link to the full MDN syntax documentation
- Selection toolbar actions are now configurable: edit the system prompt for built-in Explain / Translate / Summarize actions, scope them to certain pages, reorder them or turn them off. Built-in prompts have localized defaults, fall back automatically when not overridden, and the settings shown in the editor can be reset with one click. You can also add your own actions with a custom button name and a prompt template using variables such as `{{selected_text}}` (available: selected text, surrounding text, page URL, page title, current date, interface language). The action list keeps names, scope and enabled state easy to scan while moving infrequent reorder and delete commands into a More actions menu
- Selection actions can post-process their output with a script: define a `transform(text, vars)` function that returns the string to display, where `vars` carries the same environment variables as prompt templates. It runs in a throwaway sandbox — no access to any browser extension APIs, torn down as soon as it finishes or times out (5 s) so it cannot affect anything else; if the script fails, the original output is shown unchanged along with the reason so you can debug it. Scripts can still reach the network, so only run ones you trust

### 变更 / Changed

- 移除单独的「翻译目标语言」设置；内置翻译动作默认翻译为界面语言，需要其它目标语言时可直接修改该动作的系统提示词
- Firefox 版本现通过浏览器内置的数据同意机制声明会把用户主动提交的聊天、网页上下文、浏览活动、书签与认证信息发送给用户配置的 AI / MCP 服务，并将最低支持版本调整为 Firefox 140
- AI 回复流式输出时改为按块增量渲染，公式与代码高亮不再随每个字符全量重渲染，长回复输出更流畅 ([#61](https://github.com/maotoumao/Cebian/issues/61))
- AI 回复的流式更新现在按 80 毫秒窗口合并、只传输新增内容（此前每个模型输出片段都全量重发整条消息），长回复与工具调用期间的 CPU 占用大幅降低，打字机效果保持连贯
- 技能的 `matched-url` 改用与扩展其它部分一致的 Chrome match pattern 语法（如 `https://github.com/*`），不再用 picomatch glob；旧写法仍能向 AI 传达意图，新技能建议改用新语法
- 代码编辑器在 macOS 上的块注释快捷键改为 `Ctrl-Shift-A`，避免与使用 `Alt-A` 输入特殊字符的键盘布局冲突；整行选择与扩大语法选择现在也会按移动方向自然扩展

- Removed the separate translation target language setting. The built-in Translate action now targets the interface language by default; edit its system prompt to use another language
- The Firefox build now uses the browser's built-in data consent mechanism to disclose that user-submitted chats, page context, browsing activity, bookmarks, and authentication information are sent to user-configured AI/MCP services, and now requires Firefox 140 or later
- Streaming responses now render incrementally block by block, so formulas and code highlighting no longer re-render on every character, making long responses smoother ([#61](https://github.com/maotoumao/Cebian/issues/61))
- Streaming updates are now coalesced into 80 ms windows and carry only newly generated content (previously every model output chunk re-sent the entire message), greatly reducing CPU usage during long responses and tool calls while keeping the typing effect smooth
- A skill's `matched-url` now uses the same Chrome match-pattern syntax as the rest of the extension (e.g. `https://github.com/*`) instead of picomatch globs; older globs still convey intent to the AI, but new skills should use the new syntax
- The code editor's block-comment shortcut on macOS is now `Ctrl-Shift-A`, avoiding conflicts with keyboard layouts that use `Alt-A` for special characters; whole-line and parent-syntax selections now also extend naturally in the direction of movement

### 修复 / Fixed

- 修复 AI 回复中的粗体紧邻中日韩标点与后续文字时，Markdown 强调标记会原样显示的问题
- 修复自定义操作编辑器中长提示文本会把光标撑高的问题；已添加的页面匹配规则现在以普通文本显示，并可直接编辑，无需删除后重新添加
- 修复读取页面、截图、PDF 或划词后处理遇到一次临时初始化失败后会持续报错、只能重启浏览器恢复的问题；现在后续操作会自动重试

- Fixed Markdown emphasis markers appearing literally in AI responses when bold text ended with CJK punctuation and was immediately followed by more text
- Fixed long placeholder text stretching the caret in the custom action editor; saved page match patterns now appear as plain text and can be edited directly instead of being removed and re-added
- Fixed page reading, screenshots, PDF processing, or selection-action post-processing continuing to fail after one temporary initialization error and requiring a browser restart; later operations now retry automatically

## 1.5.0 - 2026-08-15

### 新增 / Added

- 支持编辑已发送的消息：鼠标悬停在自己的消息气泡或下方操作区可复制、编辑文案，点击「发送」后 AI 会从这条消息重新生成回复（附件保持不变） ([#44](https://github.com/maotoumao/Cebian/issues/44))
- 消息支持分支切换：编辑或重试产生的历史版本不再被删除，存在并列版本的消息会在气泡下方操作区显示「‹ n/m ›」切换器，可在不同提问 / 回复版本间来回切换，切走的分支随时可以切回来
- 所有密码类输入框新增显示 / 隐藏切换（眼睛图标），方便核对填入的内容：自定义 Provider 的 API Key、MCP 服务器的 Bearer Token、WebDAV 密码、备份加密与恢复密码

- Edit sent messages: hover over your own message bubble or its action area to copy or revise the text; after you click “Send,” the assistant regenerates its response from that message (attachments are preserved) ([#44](https://github.com/maotoumao/Cebian/issues/44))
- Branch switching on messages: past versions produced by editing or retrying are no longer deleted — messages with sibling versions show a "‹ n/m ›" switcher in the action area below the bubble, letting you flip between alternative prompts/responses and return to any branch at any time
- All password-style inputs gain a show/hide toggle (eye icon), making it easy to double-check what was entered: a custom provider's API Key, an MCP server's Bearer Token, the WebDAV password, and backup encryption/restore passwords

### 变更 / Changed

- 会话历史底层迁移为树状存储（首次启动自动无损迁移，原数据保留作保险）：这是消息编辑与分支切换的基础。备份格式保持兼容——新备份会额外携带分支信息（旧版本导入时忽略、仅还原当前分支），旧备份照常导入
- 重试不再删除旧回复：任意已完成的回复都可以重试（不再限于最后一条），被替换的版本保留为分支、可随时切回
- 上下文压缩的摘要卡片现在显示在压缩发生的时间点（对话末尾），而非插在历史中间；历史列表的消息数统计口径同步调整（不再计入摘要与授权卡片，包含所有分支）
- 读取本地文件页面（file:// 打开的 PDF / 网页）而扩展的「允许访问文件网址」权限未开启时，不再报无指向性的 "Failed to fetch"：AI 现在会明确说明原因，并给出可直接点击跳转的扩展设置页链接，开启后重试即可 ([#49](https://github.com/maotoumao/Cebian/issues/49))
- AI 回复下方的操作按钮顺序调整为「复制、重试、朗读」，让常用操作排列更符合使用顺序

- Chat history now uses a tree-structured store under the hood (migrated losslessly and automatically on first launch, with the original data kept as a safety net) — the foundation for message editing and branch switching. The backup format stays compatible: new backups additionally carry branch data (older versions ignore it and restore the current branch), and old backups import as before
- Retry no longer deletes the previous response: any completed response can be retried (not just the latest one), and replaced versions are kept as branches you can switch back to
- The context-compaction summary card now appears at the point in time when compaction happened (end of the conversation) instead of being inserted mid-history; the history list's message count changes accordingly (summaries and permission cards are no longer counted; all branches are included)
- Reading a local file:// page (a PDF or web page opened from disk) without the extension's "Allow access to file URLs" permission no longer fails with an unhelpful "Failed to fetch": the assistant now explains the cause and provides a clickable link that jumps straight to the extension settings page, so you can flip the toggle and retry ([#49](https://github.com/maotoumao/Cebian/issues/49))
- Actions below AI responses are now ordered Copy, Retry, then Read aloud, placing common actions in a more natural sequence

### 修复 / Fixed

- 修复自定义 Provider 中勾选「推理模型」后，system prompt 以 `developer` 角色发送、导致通义千问等第三方 OpenAI 兼容 API 返回 400 的问题；现在自定义模型一律使用 `system` 角色（OpenAI 端点会自动为推理模型转换，行为不受影响） ([#46](https://github.com/maotoumao/Cebian/issues/46), [#57](https://github.com/maotoumao/Cebian/issues/57))
- 修复自定义 Provider 的「最大输出 tokens」设置对硅基流动等第三方端点不生效的问题：此前该值以 `max_completion_tokens` 字段发送、被只认 `max_tokens` 的第三方静默忽略，回复会被服务端默认上限截断（表现为思考型模型只输出思考过程、没有正文）；现在自定义模型一律使用 `max_tokens` 字段 ([#54](https://github.com/maotoumao/Cebian/issues/54))

- Fixed custom-provider models marked as "reasoning" sending the system prompt with the `developer` role, which made third-party OpenAI-compatible APIs such as Qwen return 400; custom models now always use the `system` role (OpenAI endpoints auto-convert it for reasoning models, so behavior there is unchanged) ([#46](https://github.com/maotoumao/Cebian/issues/46), [#57](https://github.com/maotoumao/Cebian/issues/57))
- Fixed a custom provider's "max output tokens" setting having no effect on third-party endpoints such as SiliconFlow: the value was sent as `max_completion_tokens`, which providers that only understand `max_tokens` silently ignore, so replies got truncated at the server's default cap (visible as thinking models emitting only their thinking process and no answer); custom models now always send `max_tokens` ([#54](https://github.com/maotoumao/Cebian/issues/54))

## 1.4.2 - 2026-08-11

### 变更 / Changed

- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.84.1，跟进上游模型目录更新（新增 Claude Opus 5、Kimi K3 系列与 Qwen Token Plan Individual 等可选模型，调整 xAI/Grok 目录，思考档位收窄为服务商已验证支持的档位），并带来一批服务商健壮性修复：OAuth 登录与刷新现在能正确响应取消且不会因请求卡住而长期占用凭证锁，工具参数的可空联合类型不再把 `null` 错转成其它值，同时修复 Anthropic 首个内容块丢失、Google / Gemini 工具调用回放、OpenAI Codex 跨账号复用连接等问题
- 思考档选择器现在按当前模型动态显示它真正支持的档位：不支持的档位不再出现（如无法关闭思考的模型不再显示「关闭」），支持的模型会多出「极高 / 最大」两档；已选档位超过所换模型上限时会自动夹到该模型的可用档并按此发送，让显示与实际生效保持一致

- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.84.1, picking up upstream model-catalog refreshes (new selectable Claude Opus 5, Kimi K3, and Qwen Token Plan Individual models, an adjusted xAI/Grok catalog, and thinking levels narrowed to those the provider has verified) and a batch of provider robustness fixes: OAuth login and refresh now honor cancellation without stalled requests holding the credential lock indefinitely, nullable tool-argument unions no longer coerce `null` into another value, and Anthropic initial content blocks, Google/Gemini tool-call replay, and OpenAI Codex cross-account connection reuse are handled correctly
- The thinking-level selector now adapts to the current model, showing only the levels it actually supports — unsupported ones no longer appear (e.g. a model that can't turn thinking off no longer shows "Off"), and models that support them gain "Extra High" and "Max"; a chosen level that exceeds a newly selected model's ceiling is clamped to that model's available range and sent accordingly, so what you see matches what runs

### 修复 / Fixed

- 录制结束后不再把完整录制内容（含页面 URL、输入值与操作轨迹）打印到浏览器控制台，避免敏感信息进入日志
- 加固了页面内容注入提示词结构的防护：网页标题、URL、页面元信息与选中文本中伪造的 `<memories>`、`<user_profile>` 结构标签此前不会被清除，可能让 AI 把网页伪造的内容误当作你的记忆或个人档案；现在会一并剥除
- 修复 AI 在同一轮里连续弹出两个提问表单时、后一个会顶掉前一个的问题；现在这类提问会依次逐个进行
- 修复在设置的文件编辑器里切换文件时、上一个文件在自动保存间隔内的未保存改动会丢失的问题；现在切走前会先把待存内容落盘
- 修复部分对话反复报错「Cannot read properties of null (reading 'length')」、导致无法继续发送的问题：个别模型返回或旧版本遗留的历史消息可能带上非法的空字段，现在会在发送前自动规整，不再整轮崩溃 ([#43](https://github.com/maotoumao/Cebian/issues/43))
- 修复记忆整理在「指定了整理专用模型、但该模型或其服务商后来被删除」时永久不再运行的问题；由于自动整理是后台静默任务，此前这种情况没有任何提示。现在会退回使用当前对话模型
- 修复大型会话备份恢复期间后台休眠可能中断分块缓冲或数据库写入的问题；恢复过程现在会持续保活，并拒绝重复提交同一批恢复数据

- A finished recording no longer dumps its full contents (page URLs, typed values, and action traces) to the browser console, keeping sensitive data out of logs
- Hardened the defense against web pages injecting prompt structure: forged `<memories>` and `<user_profile>` tags in page titles, URLs, page metadata, and selected text were previously left intact, which could make the assistant treat page-supplied content as your memories or profile; they are now stripped as well
- Fixed a case where the assistant popping up two question forms in the same turn would cancel the first; such prompts now run one at a time
- Fixed unsaved edits to the previous file being lost when switching files in the settings file editor within the auto-save window; pending changes are now flushed before switching away
- Fixed conversations repeatedly failing to send with "Cannot read properties of null (reading 'length')": certain model responses or history left over from older versions could carry an invalid empty field on a message, which is now normalized before sending so the turn no longer crashes ([#43](https://github.com/maotoumao/Cebian/issues/43))
- Fixed memory organization silently never running again once its dedicated model — or that model's provider — had been deleted; because automatic organization is a background task, this failure was invisible. It now falls back to the current chat model
- Fixed background suspension interrupting chunk buffering or database writes during large session-backup restores; restore operations now stay alive until completion and reject duplicate submissions of the same restore batch

## 1.4.1 - 2026-07-14

### 新增 / Added

- 新增「页面交互」（设置 → 页面交互，默认开启）：在网页上注入一个贴边的悬浮球，单击即可打开 / 关闭侧边栏，还可拖拽移动、松手后吸附到最近一侧并记住位置；选中文本时弹出一个可拖拽的划词工具条，提供「复制 / 解释 / 翻译 / 总结」，解释、翻译、总结的结果就地流式显示，可一键复制、点击外部关闭，或「在侧边栏继续」把这次问答固化成正式对话接着深聊；AI 处理时会带上页面标题与选区周边的少量上下文以提高准确度；工具条用的 AI 可单独配置（默认跟随对话模型，方便换用更小更省的模型），翻译目标语言可选（默认跟随界面语言）；悬浮球与工具条都能分别关闭，取词 / 录制进行时自动隐藏以免干扰 ([#19](https://github.com/maotoumao/Cebian/issues/19))
- 自定义 Provider 现在可为每个模型单独设置上下文窗口与最大输出 token：上下文窗口用于更准确地触发历史压缩，最大输出可限制单次回复长度，留空则各走默认 ([#41](https://github.com/maotoumao/Cebian/issues/41))
- 自定义 Provider 新增「高级设置 → 自定义 Headers」，可为兼容 OpenAI 的接口附加任意请求头（如 Azure 的 `api-key`、各类网关的鉴权头）；用请求头鉴权时把 API Key 留空即可，且这些请求头会随备份加密保存、不写入明文配置 ([#41](https://github.com/maotoumao/Cebian/issues/41))

- Added "Page interaction" (Settings → Page interaction, on by default): injects an edge-docked floating ball on web pages that opens/closes the sidebar with a click and can be dragged around — it snaps to the nearest side and remembers where you put it; selecting text pops up a draggable mini toolbar with Copy / Explain / Translate / Summarize, where Explain, Translate and Summarize stream their result inline — you can copy it, click outside to dismiss, or "Continue in sidebar" to turn the exchange into a full conversation and keep going; a little surrounding context (page title and text around the selection) is sent along to improve accuracy; the toolbar's AI is separately configurable (defaults to the conversation model, handy for a smaller, cheaper one) and the translation target language is selectable (defaults to your interface language); the ball and toolbar can each be turned off and auto-hide while element-picking or recording is in progress ([#19](https://github.com/maotoumao/Cebian/issues/19))
- Custom (OpenAI-compatible) providers can now set a per-model context window and max output tokens: the context window drives when history gets compacted, and max output caps a single reply's length; leave either blank to use the defaults ([#41](https://github.com/maotoumao/Cebian/issues/41))
- Custom providers gain "Advanced → Custom headers": attach arbitrary request headers to an OpenAI-compatible endpoint (e.g. Azure's `api-key` or a gateway's auth header); to authenticate via a header just leave the API Key empty, and these headers are saved encrypted with a backup rather than written to the plaintext config ([#41](https://github.com/maotoumao/Cebian/issues/41))

### 变更 / Changed

- 把「压缩模型」设置重命名为「上下文压缩模型」，并优化说明文案，让它更明确是指「对话过长时用来自动压缩历史的模型」
- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.80.6，跟进上游模型目录更新（新增 GPT-5.6、Claude Sonnet 5 等可选模型）与新增更高的 `max` 思考档（对支持的模型可用），并带来一批服务商健壮性修复（长请求 token 上限、推理内容重放、重试判定、更清晰的错误信息等）
- 优化自定义 Provider 的模型列表交互：手动添加模型改为「先点按钮再输入」，输入 Model ID 后回车或点「添加」即可（此前是常驻输入框，容易输入后忘记点加号而没保存）([#41](https://github.com/maotoumao/Cebian/issues/41))

- Renamed the "Compaction model" setting to "Context compaction model" and refined its description to make clear it's the model used to automatically compact overly long conversations
- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.80.6, picking up upstream model-catalog refreshes (new selectable models such as GPT-5.6 and Claude Sonnet 5), a new higher `max` thinking level (where the model supports it), and a batch of provider robustness fixes (context-aware max-token caps, reasoning replay, retry classification, clearer error messages, etc.)
- Refined the model-list interaction for custom providers: adding a model manually is now "click to reveal, then type" — enter a Model ID and press Enter or click "Add" (previously an always-present input that was easy to fill in and then forget to click the plus) ([#41](https://github.com/maotoumao/Cebian/issues/41))

### 修复 / Fixed

- 自定义 Provider 点「自动获取」刷新模型列表时，不再清空你已为各模型设置的推理 / 多模态 / 上下文窗口等配置：仍存在的模型保留原设置，新模型补入，已消失的移除 ([#41](https://github.com/maotoumao/Cebian/issues/41))
- 编辑已存在的 MCP Server 时，清空全部自定义请求头现在能正确保存为「无」（此前因浅合并会保留旧请求头）

- Fixed refreshing a custom provider's model list via "Auto-fetch" wiping the per-model settings you had configured (reasoning / multimodal / context window, etc.): models still present keep their settings, new ones are added, and removed ones drop off ([#41](https://github.com/maotoumao/Cebian/issues/41))
- Fixed clearing all custom request headers while editing an existing MCP server not taking effect — it now correctly saves as "no headers" (a shallow merge previously kept the old headers)

## 1.4.0 - 2026-06-30

### 新增 / Added

- 文件浏览器现在把会话工作区目录（原本是一串 UUID）显示成「会话标题 · 日期」，并在进入某个工作区时于顶部展示该会话的标题与创建时间，让 AI 生成的文档更好找；设置新增「文件系统」一节，显示虚拟文件系统已用空间，并可一键打开文件浏览器 ([#26](https://github.com/maotoumao/Cebian/pull/26))
- AI 现在可以用 ask_user 一次性弹出包含多道问题的表单：每题可设单选 / 多选 / 自由文本，并可把某个选项设为默认；用户左右翻页填写、在最后一题统一提交，替代以往多轮逐个提问 ([#28](https://github.com/maotoumao/Cebian/issues/28))
- 新增「压缩模型」设置（设置 → 高级）：可单独指定上下文压缩（自动摘要过长对话）所用的模型，默认与对话模型相同，方便改用更小更省的模型来跑后台摘要 ([#40](https://github.com/maotoumao/Cebian/issues/40))
- 新增跨对话记忆（设置 → 记忆，默认关闭）：开启后 AI 会在对话中自行把关于你的持久信息存成本地 Markdown 文件（如身份、长期偏好、常用资源），下次新对话自动带上相关记忆；核心档案（名字、职业、无障碍特征等）固定写入单个 `user_profile.md` 并每轮完整注入，其余按需读取；所有记忆在设置页完全可见、可编辑、可删除，并可单独纳入备份/恢复；设置页还提供「整理记忆」按钮，一键合并重复、清理过时、规整你的记忆文件，也可开启自动整理（按间隔与新增量在后台定期进行） ([#29](https://github.com/maotoumao/Cebian/issues/29))

- The file browser now shows session workspace folders (previously raw UUIDs) as "conversation title · date", and displays the conversation's title and creation time at the top when you open a workspace, making AI-generated documents easier to find; Settings gains a "Filesystem" section that shows used space and opens the file browser in one click ([#26](https://github.com/maotoumao/Cebian/pull/26))
- The AI can now use ask_user to present a single form containing multiple questions: each can be single-select, multi-select, and/or free text, with an option markable as the default; you page through them and submit on the last question, replacing the old one-question-at-a-time prompts ([#28](https://github.com/maotoumao/Cebian/issues/28))
- Added a "Compaction model" setting (Settings → Advanced): you can pick a separate model for context compaction (auto-summarizing overly long conversations), defaulting to the conversation model, so a smaller and cheaper model can handle background summaries ([#40](https://github.com/maotoumao/Cebian/issues/40))
- Added cross-conversation memory (Settings → Memory, off by default): once enabled, the AI saves durable facts about you as local Markdown files during chats (identity, long-term preferences, where your things live) and automatically brings the relevant ones into new conversations; core profile facts (name, role, accessibility, etc.) live in a single `user_profile.md` injected in full every turn, while the rest are read on demand; every memory is fully visible, editable, and deletable in Settings, and can be included separately in backup/restore; Settings also has an "Organize memory" button that consolidates duplicates, drops stale notes, and tidies your memory files in one pass, or you can enable auto-organize to run it periodically in the background based on a minimum interval and how many new memories have accumulated ([#29](https://github.com/maotoumao/Cebian/issues/29))

### 变更 / Changed

- 升级核心 AI 引擎 pi-ai / pi-agent-core 至 0.80，跟进上游的模型目录更新与服务商兼容性修复；同步升级构建工具链（WXT、CodeMirror）
- 优化 AI 的联网搜索：现在优先用通用搜索引擎（Bing / Brave / Google / DuckDuckGo，中文场景以百度兜底）并直接定位搜索结果区读取，不再默认在当前网站里搜、也不再靠猜域名乱开标签页，找网站和资料更快更准
- 统一并优化侧边栏对话区的图标按钮观感：输入框工具栏、发送/麦克风、复制/朗读/重试等按钮现在大小与内边距一致、点按更从容；模型名称、思考档文字略微加大，输入框最小高度也略有增加
- 设置页顶部导航显示「纯图标」的宽度上限由 640px 提高到 800px：更宽的窗口下才切换为带文字的标签页

- Upgraded the core AI engine (pi-ai / pi-agent-core) to 0.80, picking up upstream model-catalog refreshes and provider compatibility fixes; also bumped the build toolchain (WXT, CodeMirror)
- Improved the AI's web search: it now prefers a general search engine (Bing / Brave / Google / DuckDuckGo, with Baidu as a Chinese fallback) and reads the results region directly instead of searching within the current site or guessing domains and opening dead tabs — finding sites and information faster and more accurately
- Unified and refined the sidepanel chat icon buttons: the composer toolbar, send/mic, and copy/read-aloud/retry buttons now share a consistent size and padding for more comfortable tapping; the model name and thinking-level labels are a touch bigger, and the composer's minimum height was increased a little
- Raised the width below which the Settings top navigation shows icon-only tabs from 640px to 800px, so labeled tabs now require a wider window

### 修复 / Fixed

- 修复站点在移动端（≤820px）导航栏中"赞助"和语言标签文字因 flex 压缩折行的问题；移动端赞助按钮退化为纯图标，极窄屏（≤380px）同步隐藏语言标签文字
- 语音输入改为「本地优先、云端兜底」：本地语音引擎不可用的浏览器（如 Edge）现在自动改用云端识别，不再误报「本设备的本地语音识别不支持当前语言」；云端识别连接失败时给出明确的网络提示 ([#33](https://github.com/maotoumao/Cebian/pull/33))
- 修复从某个对话进入设置后点返回会落到新对话的问题：现在返回会回到进入设置前正在查看的对话
- 修复在进行中的对话里进入设置再返回后，左下角模型选择器被重置为「未选中」的问题：返回正在运行的对话现在会正确恢复该对话所用的模型与思考档
- 修复 skill 导入时错误拒绝合法的 `vfs.read`、`vfs.write`、`bgFetch`、`bgFetch:<pattern>` 权限声明；声明了这些权限的 skill 此前在导入预览时会报 `unsupportedPermission` 并拒绝安装 ([#37](https://github.com/maotoumao/Cebian/pull/37) by [@LinYanZhi](https://github.com/LinYanZhi))

- Fixed nav bar text wrapping on mobile (≤820px) where the sponsor label and language label were line-breaking due to flex shrink; the sponsor button now degrades to an icon-only style on mobile, and the language label is additionally hidden on extra-narrow screens (≤380px)
- Voice input now follows "local first, cloud fallback": browsers without an on-device speech engine (such as Edge) automatically switch to cloud recognition instead of wrongly reporting that the language isn't supported on-device; a clear network message is shown when the cloud service can't be reached ([#33](https://github.com/maotoumao/Cebian/pull/33))
- Fixed the Settings back button landing on a new chat: returning from Settings now restores the conversation you were viewing before opening it
- Fixed the bottom-left model selector resetting to "none selected" after opening Settings and returning during an active conversation: returning to a running conversation now correctly restores the model and thinking level it uses
- Fixed skill import incorrectly rejecting valid `vfs.read`, `vfs.write`, `bgFetch`, and `bgFetch:<pattern>` permission declarations; skills declaring these permissions previously failed at import time with an `unsupportedPermission` error ([#37](https://github.com/maotoumao/Cebian/pull/37) by [@LinYanZhi](https://github.com/LinYanZhi))

## 1.3.3 - 2026-06-21

### 新增 / Added

- 对话输入框支持语音输入：点击麦克风按钮即可把语音实时转写进输入框，离线本地识别（基于浏览器 on-device 语音引擎，音频不离开设备），首次使用会自动下载所选语言的语音模型 ([#20](https://github.com/maotoumao/Cebian/pull/20))
- 新增通用授权页用于在标签页中完成麦克风授权（侧边栏无法直接弹出授权框）
- 每个对话各自记住自己的模型与思考档：在某个对话里切换模型/思考档只影响该对话，新对话沿用你上一次选择的模型作为默认；适合多开标签分散使用、按对话把请求分摊到不同供应商 ([#11](https://github.com/maotoumao/Cebian/pull/11))
- 使用 OpenRouter 时，请求会附带应用标识请求头（`HTTP-Referer` / `X-Title`），让 Cebian 出现在 OpenRouter 的应用榜单中；不含任何用户数据，仅对 OpenRouter 发送
- WebDAV 备份新增「断开连接」：可移除已保存的连接配置（含密码），远程已上传的快照会保留，重新连接后仍可访问
- 扩展升级后，下次打开侧边栏会自动打开更新日志页并定位到新版本，方便查看本次更新内容

- Voice input in the chat composer: click the mic button to transcribe speech into the input in real time, recognized locally on-device (the browser's on-device speech engine — audio never leaves your device); the language model for your locale is downloaded automatically on first use ([#20](https://github.com/maotoumao/Cebian/pull/20))
- Added a generic permission page to grant microphone access from a tab (the side panel can't show the prompt directly)
- Each conversation now remembers its own model and thinking level: switching the model/thinking level inside one chat affects only that chat, and a new chat defaults to the model you last picked; handy for spreading work across multiple tabs and routing requests to different providers per conversation ([#11](https://github.com/maotoumao/Cebian/pull/11))
- When using OpenRouter, requests now carry app-identifying headers (`HTTP-Referer` / `X-Title`) so Cebian appears on OpenRouter's app rankings; they contain no user data and are sent to OpenRouter only
- WebDAV backup can now be disconnected: remove the saved connection (including the password); snapshots already uploaded to the server are kept and stay accessible after reconnecting
- After an extension upgrade, opening the side panel next time automatically opens the changelog page scrolled to the new version, so you can see what changed

### 修复 / Fixed

- 备份文件名使用用户填写的名称
- 规避会话备份/恢复时的 64 MiB runtime message 体积限制
- 工具执行中点击停止后，工具卡片不再一直显示加载图标，「已取消」提示也移到工具卡片下方 ([#21](https://github.com/maotoumao/Cebian/pull/21))
- 询问用户/权限确认卡片的文本现在保留换行，多行时图标与首行对齐 ([#23](https://github.com/maotoumao/Cebian/pull/23))
- 修复文件编辑页右键菜单删除时误打开文件的问题：修复窄屏布局下的误触场景 ([#22](https://github.com/maotoumao/Cebian/pull/22))，并从根本上阻止菜单点击事件冒泡到文件行 ([#25](https://github.com/maotoumao/Cebian/pull/25) by [@Matsuko97](https://github.com/Matsuko97))
- 修复 AI 偶尔不读取页面、凭记忆编造链接就跳转的问题：现在要求链接地址必须来自页面真实 \`href\`、用户输入或工具结果，仅允许基于页面上可见样本的推导（如可见的 \`?page=2\` 翻到 \`?page=3\`），并在跳转失败时回退到重新读取页面
- 修复「关于」页与更新提示里的安装指南链接指向失效旧地址的问题（现指向重构后的文档站安装页），并按界面语言正确区分简体 / 繁体 / 英文

- Use the user-provided name for backup filenames
- Avoid the 64 MiB runtime message limit on session backup and restore
- Stop the tool card from spinning forever after cancelling a running tool, and move the "Cancelled" marker below the tool card ([#21](https://github.com/maotoumao/Cebian/pull/21))
- Preserve line breaks in ask-user and permission-prompt card text, and align the icon to the first line for multi-line text ([#23](https://github.com/maotoumao/Cebian/pull/23))
- Fixed the AI occasionally navigating to a URL invented from memory instead of reading the page: link addresses must now come from a real page \`href\`, user input, or a tool result, with derivation allowed only from a sample visible on the page (e.g. bumping a visible \`?page=2\` to \`?page=3\`), and a fallback to re-read the page when navigation fails
- Fixed the file editor accidentally opening a file when deleting via right-click: addressed the narrow-layout case ([#22](https://github.com/maotoumao/Cebian/pull/22)) and fixed the root cause of click events bubbling from the menu to the file row ([#25](https://github.com/maotoumao/Cebian/pull/25) by [@Matsuko97](https://github.com/Matsuko97))
- Fixed the install-guide link in the About page and update notice pointing at a dead old URL (now points at the rebuilt docs site's installation page), and route it to the correct Simplified / Traditional Chinese / English variant per UI language

### 变更 / Changed

- 升级 pi-agent-core / pi-ai 至 0.79.9（含 GitHub Copilot OAuth 可用模型列表改用登录账号自身的模型目录等修复）
- Skills 技能索引迁入会话级 system prompt，充分命中浏览器 prompt cache，降低安装较多 skill 时的单次请求开销 ([#24](https://github.com/maotoumao/Cebian/pull/24) by [@Matsuko97](https://github.com/Matsuko97))

- Upgrade pi-agent-core and pi-ai to 0.79.9 (includes fixes such as GitHub Copilot OAuth model availability now using the signed-in account's own model catalog)
- Moved the skills index into the session-level system prompt to better hit the browser's prompt cache, reducing per-request overhead when many skills are installed ([#24](https://github.com/maotoumao/Cebian/pull/24) by [@Matsuko97](https://github.com/Matsuko97))

## 1.3.2 - 2026-06-14

### 新增 / Added

- 备份与恢复：本地 `.zip` + WebDAV，支持可选加密
- 历史记录按时间分组并支持折叠（今天 / 7 天内 / 30 天内 / 更早）
- 聊天消息朗读按钮
- 新会话空状态加入示例卡片与品牌回落
- 预提示阶段压缩（compaction），带可取消的交互
- 新增 Ant Ling 与 NVIDIA NIM 供应商
- 按模型多模态能力控制图片上传

- Backup and restore: local `.zip` + WebDAV, with optional encryption
- Group history by time with collapsible sections (today / last 7 days / last 30 days / older)
- Read-aloud button on chat messages
- New-session empty state with example cards and brand fallback
- Pre-prompt compaction with a cancellable UX
- Add Ant Ling and NVIDIA NIM providers
- Gate image upload by each model's multimodal capability

### 修复 / Fixed

- 改用 compaction 感知的 LLM 视图，替换 maxRounds 滑动窗口 ([#9](https://github.com/maotoumao/Cebian/pull/9))
- 连通性测试失败不再阻断 API key 保存
- 自定义供应商改用 uuid 作为内部 id
- 跟随系统主题时改用 SunMoon 图标
- read_page 选择器输入清理杂散引号
- 站点根路径不再出现可见的重定向页

- Use a compaction-aware LLM view to replace the maxRounds sliding window ([#9](https://github.com/maotoumao/Cebian/pull/9))
- Connectivity test failure no longer blocks saving the API key
- Custom providers use a uuid as their internal id
- Use the SunMoon icon when following the system theme
- Sanitize stray quotes in the read_page selector input
- Avoid a visible redirect page at the site root

### 变更 / Changed

- 退役设置中的「高级」标签页并移除未使用的 maxRounds
- run_skill 改由 beforeToolCall 门控授权，不再依赖 LLM 传递 nonce
- 升级 pi-agent-core / pi-ai 至 0.79.x

- Retire the Advanced settings tab and remove the unused maxRounds
- Authorize run_skill via a beforeToolCall gate instead of an LLM-relayed nonce
- Upgrade pi-agent-core and pi-ai to 0.79.x

## 1.3.1 - 2026-05-30

### 新增 / Added

- 应用打开时弹出更新提示对话框

- In-app update notice dialog on app open

### 修复 / Fixed

- 重构 API key 供应商注册表，修复两个设置项缺陷

- Rework the API-key provider registry and fix two settings bugs

### 变更 / Changed

- 迁移 pi-agent-core / pi-ai 至 @earendil-works 0.78.0
- 更新扩展名称

- Migrate pi-agent-core and pi-ai to @earendil-works 0.78.0
- Update the extension name

## 1.3.0 - 2026-05-30

### 新增 / Added

- PDF 工具：在标签页中读取 PDF
- 聊天 markdown 内联渲染 VFS 图片
- 技能沙箱权限：bgFetch、vfs.read / vfs.write

- PDF tool: read PDFs in tabs
- Inline VFS image rendering in chat markdown
- Skill sandbox permissions: bgFetch, vfs.read / vfs.write

### 修复 / Fixed

- 瞬时断连后重新派发重试
- 修复警告对话框文本换行

- Retry dispatch after a transient disconnect
- Fix alert dialog text wrapping

### 变更 / Changed

- 为 code-review 代理指定模型

- Set the model for the code-review agent

## 1.2.1 - 2026-05-24

### 新增 / Added

- execute_js 与 read_page 支持 outputPath，将大结果直接写入 VFS 以免撑爆上下文
- 模型选择器打开时滚动到当前模型

- execute_js and read_page support outputPath to offload large results into the VFS
- Scroll to the active model when opening the model picker

### 修复 / Fixed

- Web Store 审核：shim 掉 pi-ai 的 anthropic oauth 模块
- 流式订阅中途保持会话标题
- 为合成 keypress 补齐 legacy keyCode / which / code
- 守卫历史中重复选中当前会话

- Web Store review: shim out the pi-ai anthropic oauth module
- Preserve the session title when subscribing mid-stream
- Populate legacy keyCode / which / code on synthetic keypress
- Guard against re-selecting the current session in history

### 变更 / Changed

- 技能索引随 VFS 变更事件自动失效
- Settings 路由懒加载，缩小初始包体

- Auto-invalidate the skill index from VFS change events
- Lazy-load Settings routes to shrink the initial chunk

## 1.2.0 - 2026-05-20

### 新增 / Added

- VFS 文件 / 文件夹下载与文件复制
- VFS 媒体渲染：图片与 markdown 预览、frontmatter 表格
- fs_save_url 工具：抓取 URL 并写入 VFS，带文件名推导与大小上限
- 聊天消息重试按钮
- 按 SEP-1865 内联渲染 MCP Apps

- VFS file and folder download, plus file copy
- VFS media rendering: image and markdown preview, frontmatter table
- fs_save_url tool: fetch a URL into the VFS with filename derivation and a size cap
- Retry button on chat messages
- Inline MCP Apps rendering per SEP-1865

### 修复 / Fixed

- 首次发送立即显示标题与用户消息
- 重试后停止按钮卡住与中止标记不一致
- 内联重命名时防止误激活与拖拽
- 历史面板在 flex 列中可正常滚动
- 修复 sidepanel 首帧 150px 高度残留

- Show the title and user message immediately on first send
- Fix the stop button stuck after retry and aborted-marker inconsistency
- Prevent activation and drag during inline rename
- Allow the history panel to scroll in a flex column
- Avoid a stale 150px height on sidepanel first paint

### 变更 / Changed

- 技能的 matched-url 改为否决式过滤，去掉脚手架默认通配

- Make skill matched-url a veto-only filter and drop the wildcard default

## 1.1.0 - 2026-05-09

### 变更 / Changed

- 升级 pi-agent-core / pi-ai 至 0.73.0

- Upgrade pi-agent-core and pi-ai to 0.73.0

### 移除 / Removed

- 移除 Google Gemini CLI OAuth 供应商

- Drop the Google Gemini CLI OAuth provider

## 1.0.0 - 2026-04-26

### 新增 / Added

- 首个公开版本

- Initial public release
