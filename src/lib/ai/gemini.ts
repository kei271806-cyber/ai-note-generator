import { GoogleGenerativeAI } from '@google/generative-ai'
import { buildNewsToXPostPrompt } from './prompts/news-to-x-post'

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY ?? '')

const MAX_RETRIES = 3
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function retryDelayMs(message: string, attempt: number): number | null {
  if (message.includes('429')) {
    const m = /retry in ([\d.]+)s/i.exec(message) || /"retryDelay":"(\d+)s"/.exec(message)
    return m ? Math.ceil(parseFloat(m[1]) * 1000) + 1000 : 30_000
  }
  if (message.includes('503') || message.includes('Service Unavailable')) {
    return attempt * 4_000
  }
  return null
}

/**
 * deadline（epoch ms）を超える待機はせず、その時点のエラーをそのまま投げる。
 * Vercel の実行時間上限で関数ごと落ちるのを防ぐため。
 */
async function generateText(prompt: string, deadline: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      // 1回の呼び出しも締め切りまでに打ち切る（最低5秒は待つ）
      const timeout = Math.max(5_000, deadline - Date.now())
      const model = genAI.getGenerativeModel(
        {
          model: 'gemini-2.5-flash',
          generationConfig: {
            // 短い投稿文なので思考(thinking)は不要。応答時間を短縮する
            thinkingConfig: { thinkingBudget: 0 },
          } as Record<string, unknown>,
        },
        { timeout }
      )
      const result = await model.generateContent(prompt)
      const text = result.response.text().trim()
      if (!text) throw new Error('Geminiの応答が空でした')
      return text
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const delay = retryDelayMs(msg, attempt)
      // 再試行後の生成時間（約15秒）も見込んで、間に合わないなら諦める
      if (delay === null || attempt >= MAX_RETRIES || Date.now() + delay + 15_000 > deadline) {
        throw error
      }
      console.log(`[Gemini/news] ${msg.includes('429') ? '429' : '503'} → ${Math.round(delay / 1000)}秒後にリトライ (${attempt}/${MAX_RETRIES - 1})`)
      await sleep(delay)
    }
  }
}

/**
 * AIニュースから X 用の投稿文を生成する
 * （Threads 用は Muse が担当するため、ここでは生成しない）
 */
export async function summarizeNewsToXPost(
  title: string,
  summary: string,
  deadline: number
): Promise<string> {
  return generateText(buildNewsToXPostPrompt(title, summary), deadline)
}
