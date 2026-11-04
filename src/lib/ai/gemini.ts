import { GoogleGenerativeAI } from '@google/generative-ai'
import { buildNewsToPostPrompt } from './prompts/news-to-post'
import { buildNewsToXPostPrompt } from './prompts/news-to-x-post'

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY ?? '')

// 無料枠は 5リクエスト/分/モデル。呼び出しを直列化し、最低13秒間隔を空ける
const MIN_INTERVAL_MS = 13_000
const MAX_RETRIES = 3
let lastCallAt = 0
let chain: Promise<unknown> = Promise.resolve()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function retryDelayMs(message: string, attempt: number): number | null {
  if (message.includes('429')) {
    // "Please retry in 27.02s" / "retryDelay":"27s" を優先
    const m = /retry in ([\d.]+)s/i.exec(message) || /"retryDelay":"(\d+)s"/.exec(message)
    return m ? Math.ceil(parseFloat(m[1]) * 1000) + 1000 : 30_000
  }
  if (message.includes('503') || message.includes('Service Unavailable')) {
    return attempt * 5_000
  }
  return null
}

async function callOnce(prompt: string): Promise<string> {
  const wait = lastCallAt + MIN_INTERVAL_MS - Date.now()
  if (wait > 0) await sleep(wait)
  lastCallAt = Date.now()
  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' })
  const result = await model.generateContent(prompt)
  return result.response.text().trim()
}

async function generateWithRetry(prompt: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await callOnce(prompt)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const delay = retryDelayMs(msg, attempt)
      if (delay === null || attempt >= MAX_RETRIES) throw error
      console.log(`[Gemini/news] ${msg.includes('429') ? '429' : '503'} → ${Math.round(delay / 1000)}秒後にリトライ (${attempt}/${MAX_RETRIES - 1})`)
      await sleep(delay)
    }
  }
}

// 同一インスタンス内の呼び出しを1本ずつ順番に実行する
function generate(prompt: string): Promise<string> {
  const run = chain.then(() => generateWithRetry(prompt))
  chain = run.catch(() => undefined)
  return run
}

export async function summarizeNewsToPost(
  title: string,
  summary: string
): Promise<string> {
  return generate(buildNewsToPostPrompt(title, summary))
}

export async function summarizeNewsToXPost(
  title: string,
  summary: string
): Promise<string> {
  return generate(buildNewsToXPostPrompt(title, summary))
}
