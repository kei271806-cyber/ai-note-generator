import { NextRequest, NextResponse } from 'next/server'
import { runRefillWorker } from '@/lib/buffer/scheduler'
import { runNewsFetchWorker } from '@/lib/news/fetcher'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization')
  const secret = process.env.CRON_SECRET

  // /api/cron と同じ方式：CRON_SECRET 設定時のみ検証
  if (secret && auth !== `Bearer ${secret}`) {
    console.warn('[cron/scheduler] 認証失敗')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  try {
    const [newsResult, refillResult] = await Promise.allSettled([
      runNewsFetchWorker(),
      runRefillWorker(),
    ])

    const news = newsResult.status === 'fulfilled' ? newsResult.value : { error: String(newsResult.reason) }
    console.log('[cron/scheduler] news:', JSON.stringify(news))
    if (refillResult.status === 'rejected') console.error('[cron/scheduler] refill error:', refillResult.reason)

    return NextResponse.json({
      ok: newsResult.status === 'fulfilled' && refillResult.status === 'fulfilled',
      timestamp: new Date().toISOString(),
      news,
      refill: refillResult.status === 'fulfilled' ? refillResult.value : { error: String(refillResult.reason) },
    })
  } catch (error) {
    console.error('[GET /api/cron/scheduler]', error)
    return NextResponse.json({ error: 'スケジューラ実行に失敗しました' }, { status: 500 })
  }
}
