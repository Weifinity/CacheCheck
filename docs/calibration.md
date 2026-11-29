# 阈值校准

`src/core/analyze.ts` 里的 `THRESHOLDS` 和 `PROTOCOL_OVERHEAD` 目前是保守的初始值。发布前要用官方接口跑一遍，确认它们在真实分词器和真实缓存行为下成立。

## 要确认的事

| 项目 | 期望 | 不成立时要改什么 |
|---|---|---|
| 每个词的 token 数（`tokensPerWord`） | 接近 1，并且两次检测之间稳定 | 换掉在某个分词器里会被拆成多个 token 的词（`src/core/words.ts`） |
| 固定部分（`fixedTokens`） | 官方接口上等于问题 token 加上协议格式开销，几次检测之间相差不超过 10 | 按实测值更新 `PROTOCOL_OVERHEAD`，再据此收紧 `fixedTokensNormal` 和 `injectionTokens` |
| 冷启动缓存读取 | 官方接口上始终为 0 | `coldReadTolerance` |
| 重复请求命中比例 | Claude 每次接近 100%；OpenAI 多数在 99% 左右（按 128 token 取整） | `ownHitPass` |
| 同一前缀的输入总数 | 完全一致或只差几个 token | `consistencyAbs`、`consistencyRel` |

## 步骤

1. 准备官方 Anthropic 和 OpenAI 的 Key，以及至少一家真实中转站的 Key。Key 放在仓库外面，例如 `~/.config/cachecheck/calibration.env`，权限 600。
2. 每个协议挑 2 到 3 个常用模型，每个模型跑 3 次，用 `--out` 把报告保存到 `calibration/raw/`（已加入 `.gitignore`，不会提交）：

   ```bash
   set -a; . ~/.config/cachecheck/calibration.env; set +a
   CACHECHECK_API_KEY=$ANTHROPIC_API_KEY npm run cli -- -u https://api.anthropic.com -m claude-sonnet-4-5 -y --out calibration/raw/anthropic-sonnet-1.json
   CACHECHECK_API_KEY=$OPENAI_API_KEY npm run cli -- -u https://api.openai.com/v1 -m gpt-5 -y --out calibration/raw/openai-responses-gpt5-1.json
   CACHECHECK_API_KEY=$OPENAI_API_KEY npm run cli -- -u https://api.openai.com/v1 -m gpt-5 -p chat -y --out calibration/raw/openai-chat-gpt5-1.json
   ```

3. 汇总每份报告的 `analysis.tokensPerWord`、`analysis.fixedTokens`、各请求的 `usage`，按上表更新阈值。
4. 把有代表性的真实响应去掉 Key 和站点地址后，整理成测试样本放进 `test/fixtures/`，让测试覆盖真实格式。
5. 再对中转站跑一遍，确认结论和人工判断一致。
