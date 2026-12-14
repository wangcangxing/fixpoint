/**
 * Endpoint/protocol strategy for inline (FIM) completion.
 *
 * Why this exists: the host used to hard-code `${baseURL}/completions` and a
 * `{prompt, suffix}` body. That works for a raw FIM endpoint, but:
 *
 *   - DeepSeek's FIM is Beta-only: the documented URL is
 *     `https://api.deepseek.com/beta/completions`. `https://api.deepseek.com/completions`
 *     returns HTTP 400 "completions api is only available when using beta api".
 *     So the SHIPPED DEFAULT never produced a single completion.
 *   - Most OpenAI-compatible backends (Ollama / vLLM / Qwen / LM Studio) have
 *     no `/completions` at all — only `/chat/completions`. Switching the chat
 *     model silently killed ghost text.
 *   - A chat fallback on a thinking model returns `reasoning_content` and an
 *     EMPTY `content`. DeepSeek's documented switch is
 *     `{"thinking": {"type": "disabled"}}`; without it the ghost text is blank.
 *
 * All of the above was verified against the live API (2026-12-08). The rules are
 * kept here as pure functions so `verify/fim-unit.mjs` can pin them down without
 * a browser, a key, or a network.
 *
 * @module keil-fim
 */

/** Matches the official DeepSeek OpenAI-compatible origin (and its /vN aliases). */
const DEEPSEEK_ORIGIN = /^https?:\/\/api\.deepseek\.com(?::\d+)?(?:[/?#]|$)/i

/**
 * Chat fallback instruction. Deliberately terse: every token here is paid for on
 * every keystroke, and any prose the model emits becomes ghost text.
 */
export const CHAT_FIM_SYSTEM =
  'You are a fill-in-the-middle code completion engine. ' +
  'Output ONLY the code that belongs between <PREFIX> and <SUFFIX>. ' +
  'No explanation, no markdown fences, no restating the prefix.'

/** True for failures where trying the OTHER endpoint has a chance of working. */
export function isRetryableStatus(status) {
  // Auth/rate-limit problems are the same on both endpoints: retrying would only
  // double-charge the failed attempt. Everything else >=400 means "this endpoint
  // does not speak this protocol", which is exactly when a fallback helps.
  if (status === 401 || status === 402 || status === 403 || status === 429) return false
  return Number(status) >= 400
}

/**
 * Ordered endpoint candidates for one completion request.
 *
 * @param {object} ai - `effectiveAi()` output (chat + inline roles).
 * @returns {Array<{kind: 'fim'|'chat', url: string, model: string, apiKey: string,
 *                   disableThinking: boolean}>}
 */
export function completionPlans(ai) {
  const inline = ai?.inline ?? {}
  const baseURL = String(inline.baseURL || ai?.baseURL || 'https://api.deepseek.com').replace(/\/+$/, '')
  const model = String(inline.model || ai?.model || '')
  const apiKey = String(inline.apiKey || ai?.apiKey || '')
  const explicit = String(inline.url || '').trim()
  const style = inline.apiStyle === 'fim' || inline.apiStyle === 'chat' ? inline.apiStyle : 'auto'
  // A base_url that already ends in /beta is the user's own way of opting in;
  // appending /completions to it is already correct, so don't rewrite it again.
  const deepseek = DEEPSEEK_ORIGIN.test(baseURL) && !/\/beta$/i.test(baseURL)
  const disableThinking = inline.disableThinking !== false

  const make = (kind, url) => ({
    kind,
    url,
    model,
    apiKey,
    disableThinking: kind === 'chat' && disableThinking,
  })

  const chatUrl = `${baseURL}/chat/completions`
  // An explicit URL is a contract with the user: use it as-is and never silently
  // fall back to a different endpoint (that would mask a typo with a bill).
  if (explicit) {
    return [make(/\/chat\/completions\/?$/i.test(explicit) ? 'chat' : 'fim', explicit)]
  }

  const fimUrl = deepseek
    ? `${baseURL.replace(/\/v\d+$/i, '')}/beta/completions`
    : `${baseURL}/completions`

  if (style === 'fim') return [make('fim', fimUrl)]
  if (style === 'chat') return [make('chat', chatUrl)]
  // auto: prefer a real FIM endpoint (cheaper, no chat template overhead), then
  // fall back to chat for providers that only implement /chat/completions.
  return [make('fim', fimUrl), make('chat', chatUrl)]
}

/** The request body for one candidate. Pure, so it can be asserted in a unit test. */
export function requestBodyForPlan(plan, prefix, suffix, options = {}) {
  const { maxTokens = 96, stop = [], stream = false } = options
  if (plan.kind === 'chat') {
    return {
      model: plan.model,
      messages: [
        { role: 'system', content: CHAT_FIM_SYSTEM },
        { role: 'user', content: `<PREFIX>\n${prefix}\n<SUFFIX>\n${suffix}\n<MIDDLE>` },
      ],
      max_tokens: maxTokens,
      temperature: 0,
      stream,
      stop,
      // DeepSeek's thinking mode puts the answer in `reasoning_content` and leaves
      // `content` empty (measured). Unknown fields are ignored by the usual
      // OpenAI-compatible servers; `inline.disableThinking: false` opts out.
      ...(plan.disableThinking ? { thinking: { type: 'disabled' } } : {}),
    }
  }
  return {
    model: plan.model,
    prompt: prefix,
    suffix,
    max_tokens: maxTokens,
    temperature: 0,
    stream,
    stop,
  }
}

/**
 * Read one JSON frame/response, accepting BOTH protocol shapes:
 *   FIM   -> choices[0].text
 *   chat  -> choices[0].message.content / choices[0].delta.content
 * Thinking text is surfaced separately, never as the completion itself.
 */
export function parseCompletionPayload(json) {
  const choice = json?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const delta = choice.delta ?? {}
  return {
    text: choice.text ?? delta.content ?? message.content ?? '',
    reasoning: delta.reasoning_content ?? message.reasoning_content ?? '',
    usage: json?.usage ?? null,
    finishReason: choice.finish_reason ?? '',
  }
}
