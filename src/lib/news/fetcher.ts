import { summarizeNewsToXPost } from '@/lib/ai/gemini'
import { createPost, existsBySourceId, generateId } from '@/lib/notion/posts'

const NEWS_SOURCES = [
  {
    name: 'Ledge.ai',
    url: 'https://news.google.com/rss/search?q=site:ledge.ai&hl=ja&gl=JP&ceid=JP:ja',
    maxItems: 3,
  },
  {
    name: 'TechCrunch AI',
    url: 'https://techcrunch.com/category/artificial-intelligence/feed/',
    maxItems: 2,
  },
  {
    name: 'VentureBeat AI',
    url: 'https://venturebeat.com/category/ai/feed/',
    maxItems: 2,
  },
]

// X用のAIニュース投稿だけを生成する（Threads用は Muse が担当）
// 1回の実行で新規生成するのは最大この件数まで（ニュース1件 = Gemini 1回）
const MAX_NEW_PER_RUN = 3
// Vercel の実行時間上限（60秒）より前に必ず返す
const TIME_BUDGET_MS = 45_000

interface RSSItem {
  title: string
  link: string
  description: string
  pubDate: string
}

function extractTag(xml: string, tag: string): string {
  const cdata = new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`, 'i').exec(xml)
  if (cdata) return cdata[1].trim()
  const plain = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(xml)
  if (plain) return plain[1].replace(/<[^>]+>/g, '').trim()
  return ''
}

function parseRSS(xml: string): RSSItem[] {
  const items: RSSItem[] = []
  const itemRegex = /<item>([\s\S]*?)<\/item>/g
  let match

  while ((match = itemRegex.exec(xml)) !== null) {
    const raw = match[1]
    const title = extractTag(raw, 'title')
    const description = extractTag(raw, 'description')
    const pubDate = extractTag(raw, 'pubDate')

    // <link> は自己終了タグの場合がある
    const linkMatch = /<link>([^<]+)<\/link>/.exec(raw) || /<guid[^>]*>([^<]+)<\/guid>/.exec(raw)
    const link = linkMatch ? linkMatch[1].trim() : ''

    if (title && link) {
      items.push({ title, link, description, pubDate })
    }
  }

  return items
}

function cleanTitle(title: string): string {
  // Google News の "タイトル - サイト名" から サイト名を除去
  return title.replace(/\s*[-–]\s*(Ledge\.ai|TechCrunch|VentureBeat)[^$]*$/i, '').trim()
}

function isRecent(pubDate: string, days = 3): boolean {
  if (!pubDate) return true
  const date = new Date(pubDate)
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  return date >= cutoff
}

export async function runNewsFetchWorker(): Promise<{ saved: number; log: string[] }> {
  const log: string[] = []
  let saved = 0
  const startedAt = Date.now()
  const deadline = startedAt + TIME_BUDGET_MS

  for (const source of NEWS_SOURCES) {
    if (Date.now() > deadline) {
      log.push(`[${source.name}] スキップ（時間切れ・次回に回します）`)
      continue
    }
    if (saved >= MAX_NEW_PER_RUN) {
      log.push(`[${source.name}] スキップ（今回の上限${MAX_NEW_PER_RUN}件に到達）`)
      continue
    }
    log.push(`[${source.name}] 取得中...`)

    try {
      const res = await fetch(source.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RSS reader)' },
        signal: AbortSignal.timeout(5000),
        // Next.js のデータキャッシュを使わず毎回取得する。
        // 指定がないと Vercel 上で取得結果が保存され、11/8 時点の古い RSS が使い回されていた
        cache: 'no-store',
      })
      if (!res.ok) {
        log.push(`[${source.name}] HTTP ${res.status}`)
        continue
      }

      const xml = await res.text()
      const allItems = parseRSS(xml)
      const items = allItems
        .filter((item) => isRecent(item.pubDate))
        .slice(0, source.maxItems)

      // 調査用：取得元が何を返したかを記録する（本番でだけ記事が0件になる原因の切り分け）
      // 0件のときだけ応答の冒頭も出す（HTMLの確認画面などが返っていないかを見るため）
      const latest = allItems.map((i) => i.pubDate).filter(Boolean)
        .map((d) => new Date(d)).filter((d) => !isNaN(d.getTime()))
        .sort((a, b) => b.getTime() - a.getTime())[0]
      log.push(
        `[${source.name}] 診断: HTTP ${res.status} / ${res.headers.get('content-type') ?? '-'} / ${xml.length}文字 / ` +
        `記事${allItems.length}件 / 最新 ${latest ? latest.toISOString() : '-'}`
      )
      if (allItems.length === 0) {
        log.push(`[${source.name}] 診断: 応答の冒頭 ${JSON.stringify(xml.slice(0, 160))}`)
      }

      log.push(`[${source.name}] ${items.length}件（直近3日）`)

      for (const item of items) {
        if (saved >= MAX_NEW_PER_RUN) break
        if (Date.now() + 15_000 > deadline) {
          log.push('  時間切れのため残りは次回に回します')
          break
        }
        try {
        // X用の行は source_id にリンク + "__x" を入れている（過去分と同じ形式）
        const sourceId = `${item.link}__x`

        if (await existsBySourceId(sourceId)) {
          log.push(`  スキップ（保存済み）: ${cleanTitle(item.title).slice(0, 40)}`)
          continue
        }

        const title = cleanTitle(item.title)
        const summary = item.description.slice(0, 300) || title

        const xContent = await summarizeNewsToXPost(title, summary, deadline)

        await createPost({
          id: generateId(),
          content: xContent,
          source_type: 'ai_news',
          source_id: sourceId,
          post_type: 'AIニュース解説',
          priority: 6,
          status: 'draft',
          platform: 'x',
        })

        log.push(`  ✓ 保存(X): ${title.slice(0, 40)}`)
        saved++
        } catch (itemErr) {
          const m = itemErr instanceof Error ? itemErr.message : String(itemErr)
          log.push(`  ✗ 生成/保存エラー: ${cleanTitle(item.title).slice(0, 40)} — ${m}`)
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log.push(`[${source.name}] エラー: ${msg}`)
    }
  }

  console.log('[news] X saved=' + saved + '\n' + log.join('\n'))
  return { saved, log }
}
