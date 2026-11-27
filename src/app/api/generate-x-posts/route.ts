/**
 * app/api/generate-x-posts/route.ts
 * POST /api/generate-x-posts
 * 記事本文からThreads投稿を1つ生成する
 */

import { GoogleGenerativeAI } from '@google/generative-ai'
import { NextRequest, NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

const THREADS_MAX_CHARS = 500

function truncateToLimit(text: string, limit: number): string {
  if (text.length <= limit) return text
  const sub = text.slice(0, limit)
  const last = Math.max(
    sub.lastIndexOf('。'),
    sub.lastIndexOf('！'),
    sub.lastIndexOf('？'),
    sub.lastIndexOf('\n'),
  )
  return last > 0 ? text.slice(0, last + 1) : sub
}

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)

// Gemini の一時的な混雑（503）・レート制限（429）のときだけ、待ってから最大2回再試行する
async function generateWithRetry<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const retryable = /\b(503|429)\b|Service Unavailable|high demand/i.test(msg)
      if (!retryable || attempt >= maxRetries) throw error
      const waitMs = (attempt + 1) * 3000
      console.warn(`[generate-threads-post] Gemini一時エラー。${waitMs / 1000}秒後に再試行 (${attempt + 1}/${maxRetries})`)
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
}

export async function POST(req: NextRequest) {
  try {
    const { article, noteUrl } = await req.json()

    if (!article) {
      return NextResponse.json(
        { success: false, error: '記事本文は必須です' },
        { status: 400 }
      )
    }

    // URLは末尾にコードで付け足すため、その分（URL＋改行1文字）を本文の上限から引く
    const url: string = (noteUrl ?? '').trim()
    const bodyLimit = url ? THREADS_MAX_CHARS - (url.length + 1) : THREADS_MAX_CHARS

    const prompt = `あなたはSNSマーケティングのプロです。
以下のnote記事を「紹介する」Threads投稿を1つ生成してください。

【目的】
・読んだ人が「続きが気になる」と思い、noteのリンクを押すこと
・記事の中身を全部伝える必要はない。要約ではなく予告編として書く

【構成】
1. フック（1〜2行）：読者の悩みや意外な事実で手を止める
2. この記事でわかること（箇条書き2〜3点、各1行・20字前後）
3. 誘導の一文（例：続きはnoteで）

【ルール】
・本文は200〜300文字を目安にする（上限${bodyLimit}文字、厳守）
・具体的な手順やノウハウの中身は書かない。「何がわかるか」だけを書く
・スマホで読みやすく改行する
・難しい言葉は使わない
・断定口調でOK
・マークダウン記号（**、#、> など）は使わない。Threadsでは記号のまま表示されるため
・絵文字は使っても2つまで
・URLは書かない（システムが末尾に自動で付ける）
・読み手はAI初心者の会社員

【出力フォーマット】
以下のJSON形式のみで返すこと。{ と } の外側に文字を一切書かないこと：
{
  "post": "投稿文（URLなし）"
}

【note記事本文】
${article.slice(0, 3000)}`

    console.log('[generate-threads-post] Threads投稿生成中...')

    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' })
    const result = await generateWithRetry(() => model.generateContent(prompt))
    const rawText = result.response.text().trim()

    const match = rawText.match(/\{[\s\S]*\}/)
    if (!match) {
      throw new Error('Gemini からの JSON レスポンスが見つかりませんでした')
    }
    const parsed = JSON.parse(match[0])
    const rawPost: string = parsed.post
    if (!rawPost) {
      throw new Error('Gemini のレスポンスに post フィールドがありませんでした')
    }

    // 念のためモデルが書いたURLを除去し、本文だけを上限内に収めてからURLを付け直す
    const bodyRaw = (url ? rawPost.split(url).join('') : rawPost)
      .replace(/\*\*(.+?)\*\*/g, '$1') // 太字記号を除去（Threadsは非対応）
      .replace(/^#{1,6}\s+/gm, '')       // 見出し記号を除去
      .trim()
    const body = truncateToLimit(bodyRaw, bodyLimit)
    if (bodyRaw.length > bodyLimit) {
      console.warn(`[generate-threads-post] 本文${bodyRaw.length}文字 → ${body.length}文字にトランケート`)
    }
    const post = url ? `${body}\n${url}` : body

    console.log('[generate-threads-post] 生成完了')

    return NextResponse.json({ success: true, post })

  } catch (error) {
    const message = error instanceof Error ? error.message : '不明なエラー'
    console.error('[generate-threads-post] エラー:', message)
    return NextResponse.json(
      { success: false, error: message },
      { status: 500 }
    )
  }
}
