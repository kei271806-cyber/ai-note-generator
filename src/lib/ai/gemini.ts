import { GoogleGenerativeAI } from '@google/generative-ai'
import { buildNewsToPostPrompt } from './prompts/news-to-post'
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
async function generateJson(prompt: string, deadline: number): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      // 1回の呼び出しも締め切りまでに打ち切る（最低5秒は待つ）
      const timeout = Math.max(5_000, deadline - Date.now())
      const model = genAI.getGenerativeModel(
        {
          model: 'gemini-2.5-flash',
          generationConfig: {
            responseMimeType: 'application/json',
            // 短い投稿文なので思考(thinking)は不要。応答時間を短縮する
            thinkingConfig: { thinkingBudget: 0 },
          } as Record<string, unknown>,
        },
        { timeout }
      )
      const result = await model.generateContent(prompt)
      return result.response.text().trim()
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
 * 1回のGemini呼び出しで Threads用・X用 の2投稿をまとめて生成する
 * （無料枠 5回/分 に対して、ニュース1件 = 1回で済ませる）
 */
export async function summarizeNewsToPosts(
  title: string,
  summary: string,
  deadline: number
): Promise<{ threads: string; x: string }> {
  const prompt = `以下の【依頼1】【依頼2】をそれぞれ実行し、結果を次のJSON形式だけで出力してください。
{"threads": "依頼1の投稿文", "x": "依頼2の投稿文"}
各依頼にある「投稿文のみ出力」は、各値に投稿文だけを入れるという意味です。説明・コードブロックは不要です。

【依頼1】
${buildNewsToPostPrompt(title, summary)}

【依頼2】
${buildNewsToXPostPrompt(title, summary)}`

  const text = await generateJson(prompt, deadline)
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new Error(`Geminiの応答がJSONではありません: ${text.slice(0, 80)}`)
  }
  const obj = parsed as { threads?: unknown; x?: unknown }
  if (typeof obj.threads !== 'string' || typeof obj.x !== 'string' || !obj.threads.trim() || !obj.x.trim()) {
    throw new Error(`Geminiの応答に threads/x がありません: ${text.slice(0, 80)}`)
  }
  return { threads: obj.threads.trim(), x: obj.x.trim() }
}
