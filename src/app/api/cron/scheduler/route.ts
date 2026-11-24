import { NextRequest, NextResponse } from 'next/server'
import { runRefillWorker } from '@/lib/buffer/scheduler'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: NextRequest) {
  const auth = req.headers.get('authorization')
  const secret = process.env.CRON_SECRET

  // /api/cron と同じ方式：CRON_SECRET 設定時のみ検証
  if (secret && auth !== `Bearer ${secret}`) {
    console.warn('[cron/scheduler] 認証失敗')
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // AIニュース生成は /api/cron/news に分離（同時実行でNotionのレート制限・時間切れになるため）
  try {
    const refill = await runRefillWorker()
    return NextResponse.json({ ok: true, timestamp: new Date().toISOString(), refill })
  } catch (error) {
    console.error('[GET /api/cron/scheduler]', error)
    return NextResponse.json({ error: 'スケジューラ実行に失敗しました' }, { status: 500 })
  }
}
