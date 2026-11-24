import { NextRequest, NextResponse } from 'next/server'
import { runNewsFetchWorker } from '@/lib/news/fetcher'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Vercel Cron から1日3回呼ばれ、X用のAIニュース投稿を生成する
export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization')
  const secret = process.env.CRON_SECRET

  if (secret && auth !== `Bearer ${secret}`) {
    console.warn('[cron/news] 認証失敗')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const result = await runNewsFetchWorker()
    return NextResponse.json({ ok: true, timestamp: new Date().toISOString(), ...result })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('[cron/news]', msg)
    return NextResponse.json({ ok: false, error: msg }, { status: 500 })
  }
}
