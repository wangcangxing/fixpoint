#!/usr/bin/env node
/**
 * Unit test for the completion protocol strategy in ../../keil-fim.mjs.
 *
 * Pins down the facts verified against the live DeepSeek API on 2026-12-08:
 *   - FIM is Beta-only: https://api.deepseek.com/beta/completions, while the
 *     plain /completions returns HTTP 400.
 *   - Chat-only backends (Ollama / vLLM / Qwen) need a /chat/completions
 *     fallback, and a thinking model must be told `thinking: disabled` or its
 *     answer lands in reasoning_content with an empty content.
 *
 * Usage: node keil-ide/verify/fim-unit.mjs
 */
import {
  CHAT_FIM_SYSTEM,
  completionPlans,
  isRetryableStatus,
  parseCompletionPayload,
  requestBodyForPlan,
} from '../../keil-fim.mjs'

let failed = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failed += 1
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : `\n      got      ${JSON.stringify(actual)}\n      expected ${JSON.stringify(expected)}`}`,
  )
}

const ai = (overrides = {}) => ({
  baseURL: 'https://api.deepseek.com',
  model: 'deepseek-flash',
  apiKey: 'test-key',
  inline: { enabled: true, maxTokens: 96, stop: ['\n\n', '```'], ...overrides },
})

/* ---------- endpoint negotiation ---------- */
const deepseek = completionPlans(ai())
check('DeepSeek 默认先走官方 beta FIM 端点', deepseek[0].url, 'https://api.deepseek.com/beta/completions')
check('DeepSeek auto 保留 chat 兜底', deepseek.map((p) => p.kind), ['fim', 'chat'])
check('chat 兜底 URL 正确', deepseek[1].url, 'https://api.deepseek.com/chat/completions')
check('DeepSeek 的 plan 带模型与密钥', [deepseek[0].model, deepseek[0].apiKey], ['deepseek-flash', 'test-key'])

const withV1 = completionPlans(ai({ baseURL: 'https://api.deepseek.com/v1' }))
check('baseURL 带 /v1 时不会拼出 /v1/beta', withV1[0].url, 'https://api.deepseek.com/beta/completions')

const withBeta = completionPlans(ai({ baseURL: 'https://api.deepseek.com/beta' }))
check('用户自己填了 /beta 就不再改写', withBeta[0].url, 'https://api.deepseek.com/beta/completions')

const ollama = completionPlans(ai({ baseURL: 'http://127.0.0.1:11434/v1', model: 'qwen2.5-coder:1.5b' }))
check('非 DeepSeek 端点用普通 /completions', ollama[0].url, 'http://127.0.0.1:11434/v1/completions')
check('非 DeepSeek 也有 chat 兜底', ollama[1].url, 'http://127.0.0.1:11434/v1/chat/completions')

check('apiStyle=chat 只发 chat', completionPlans(ai({ apiStyle: 'chat' })).map((p) => p.kind), ['chat'])
check('apiStyle=fim 只发 fim', completionPlans(ai({ apiStyle: 'fim' })).map((p) => p.kind), ['fim'])
const explicit = completionPlans(ai({ url: 'http://localhost:8000/completions' }))
check('显式端点不静默降级（只用一条）', [explicit.length, explicit[0].url], [1, 'http://localhost:8000/completions'])
const explicitChat = completionPlans(ai({ url: 'http://localhost:8000/v1/chat/completions' }))
check('显式 chat 端点被识别为 chat', explicitChat[0].kind, 'chat')

/* ---------- request bodies ---------- */
const fimPlan = completionPlans(ai())[0]
const fimBody = requestBodyForPlan(fimPlan, 'void main() {\n    ', '\n}', {
  maxTokens: 64,
  stop: ['\n\n', '```', '\n'],
  stream: true,
})
check('FIM body 用 prompt/suffix', [fimBody.prompt, fimBody.suffix], ['void main() {\n    ', '\n}'])
check('FIM body 不含 messages', fimBody.messages, undefined)
check('FIM body 参数', [fimBody.model, fimBody.max_tokens, fimBody.temperature, fimBody.stream, fimBody.stop], [
  'deepseek-flash', 64, 0, true, ['\n\n', '```', '\n'],
])

const chatPlan = completionPlans(ai())[1]
const chatBody = requestBodyForPlan(chatPlan, '    TMOD = ', ';\n    TH0 = 0;', {
  maxTokens: 32,
  stop: ['\n'],
  stream: false,
})
check('chat 兜底关闭思考（官方 thinking 参数）', chatBody.thinking, { type: 'disabled' })
check('chat 兜底用 messages 而不是 prompt', [chatBody.messages.length, chatBody.prompt], [2, undefined])
check('chat 兜底 system 提示存在', chatBody.messages[0].content, CHAT_FIM_SYSTEM)
check('chat 兜底把前后缀放进 user 消息', chatBody.messages[1].content.includes('<PREFIX>\n    TMOD = \n<SUFFIX>\n;\n    TH0 = 0;\n<MIDDLE>'), true)
check('关闭 disableThinking 后不再带 thinking 字段', requestBodyForPlan(
  { ...chatPlan, disableThinking: false },
  'a',
  'b',
  {},
).thinking, undefined)

/* ---------- response parsing ---------- */
check('解析 FIM 非流式 text', parseCompletionPayload({ choices: [{ text: '0x01' }], usage: { total_tokens: 3 } }), {
  text: '0x01', reasoning: '', usage: { total_tokens: 3 }, finishReason: '',
})
check('解析 chat 流式 delta.content', parseCompletionPayload({ choices: [{ delta: { content: 'while' } }] }).text, 'while')
check('解析 chat 非流式 message.content', parseCompletionPayload({ choices: [{ message: { content: '_nop_();' } }] }).text, '_nop_();')
const thinkingOnly = parseCompletionPayload({ choices: [{ delta: { reasoning_content: 'I should...' } }] })
check('思考文本单独暴露，绝不充当补全', [thinkingOnly.text, thinkingOnly.reasoning], ['', 'I should...'])
check('finish_reason 透传', parseCompletionPayload({ choices: [{ text: 'x', finish_reason: 'stop' }] }).finishReason, 'stop')

/* ---------- retry policy ---------- */
check('400/404/500 可换端点', [400, 404, 405, 500].map(isRetryableStatus), [true, true, true, true])
check('鉴权/限流错误不换端点（避免重复计费）', [401, 402, 403, 429].map(isRetryableStatus), [false, false, false, false])
check('成功不重试', isRetryableStatus(200), false)

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exitCode = failed ? 1 : 0
