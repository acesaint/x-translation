# X-Translation · 本地大模型中英互译

Tampermonkey（Brave / Chrome / Edge 可用）油猴脚本：按 `Alt+D` 调用本地 llama.cpp 或远程大模型（OpenAI 兼容接口）做中英互译。

## 功能

- **输入框就地翻译**：焦点在输入框 / textarea / contenteditable 时按热键，选区（或全文）译完直接替换回原处；输入框不允许写入时自动改为卡片显示
- **网页划词翻译**：选中任意文字按热键，弹出译文卡片，流式逐字输出
- **流式输出**：fetch + SSE 逐字渲染，首字约 0.3s；页面 CSP 受限时自动降级 GM_xhr 非流式
- **可取消**：新请求自动中断旧请求；关闭卡片即取消在途生成（llama.cpp 单 slot 不排队）
- **配置方案（Profile）**：把「服务地址 / 模型 / API Key」存成命名模板，设置面板选中即换，或从 Tampermonkey 菜单「切换方案」一键轮换本地模型 ↔ 远程大模型
- **防截断**：`finish_reason === 'length'` 检测，截断时角标提示；超长输入自动限长
- **竞态防护**：输入框回写前校验原文未变；富文本选区失效改走卡片，绝不错位插入

## 安装

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 扩展
2. 打开 `X-Translation.user.js` → 点 raw 地址安装，或新建脚本粘贴全文
3. 本地 llama.cpp 启动示例（OpenAI 兼容端口）：

```bash
llama-server -m your-model.gguf --port 8765 --temp 0.05 --top-p 0.8 --flash-attn --mlock
```

4. 远程接口（如 DeepSeek）：设置面板填入 endpoint / model / API Key，首次调用时 Tampermonkey 会弹跨域授权，选「总是允许」即可

## 使用

| 操作 | 效果 |
|---|---|
| `Alt+D`（可自定义） | 翻译输入框选区 / 全文，或网页划词 |
| `Esc` | 关闭译文卡片（设置面板用 ✕ 关闭） |
| Tampermonkey 菜单 | 「设置」「切换方案」 |

## 边界说明

快捷键仅在网页内生效：浏览器地址栏 / 设置页 / DevTools 属于浏览器 UI，脚本收不到按键。翻译搜索词请改用网页搜索框：输入中文 → `Alt+D` → 回车。

## License

MIT
