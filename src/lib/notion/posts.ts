import { Client } from '@notionhq/client'
import type { XPost, PostStatus, SourceType, QueueBalance, Platform } from '@/types'
import { extractBodyText, isContentEmpty } from '@/lib/notion/content-fallback'

const notion = new Client({ auth: process.env.NOTION_API_KEY, timeoutMs: 15000 })

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** i))
      }
    }
  }
  throw lastErr
}

function getDbId(): string {
  const id = process.env.NOTION_POSTS_DB_ID
  if (!id) throw new Error('NOTION_POSTS_DB_ID が未設定です')
  return id
}

const TARGET_RATIO: Record<string, number> = {
  dev_log: 0.40,
  ai_news: 0.25,
  insight: 0.20,
  article: 0.15,
  failure: 0.00,
  memo: 0.00,
}

export function generateId(): string {
  const ts = Date.now()
  const rand = Math.random().toString(36).slice(2, 7)
  return `post_${ts}_${rand}`
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function notionPageToPost(page: any): XPost {
  const p = page.properties
  return {
    notion_page_id: page.id,
    id: p['id']?.title?.[0]?.plain_text ?? '',
    content: p['content']?.rich_text?.map((t: { plain_text: string }) => t.plain_text).join('') ?? '',
    source_type: (p['source_type']?.select?.name ?? 'memo') as SourceType,
    source_id: p['source_id']?.rich_text?.[0]?.plain_text,
    post_type: p['post_type']?.select?.name ?? '短文',
    priority: p['priority']?.number ?? 5,
    status: (p['status']?.select?.name ?? 'draft') as PostStatus,
    scheduled_at: p['scheduled_at']?.date?.start,
    buffered_at: p['buffered_at']?.date?.start,
    posted_at: p['posted_at']?.date?.start,
    impressions: p['impressions']?.number ?? undefined,
    likes: p['likes']?.number ?? undefined,
    reposts: p['reposts']?.number ?? undefined,
    buffer_post_id: p['buffer_post_id']?.rich_text?.[0]?.plain_text,
    error_message: p['error_message']?.rich_text?.[0]?.plain_text,
    created_at: page.created_time,
    platform: (p['platform']?.select?.name ?? 'threads') as Platform,
  }
}

export async function getPosts({
  status,
  sourceTypes,
  limit = 200,
}: {
  status?: PostStatus
  sourceTypes?: SourceType[]
  limit?: number
} = {}): Promise<XPost[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const conditions: any[] = []

  if (status) {
    conditions.push({ property: 'status', select: { equals: status } })
  }
  if (sourceTypes && sourceTypes.length > 0) {
    conditions.push({
      or: sourceTypes.map((t) => ({ property: 'source_type', select: { equals: t } })),
    })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const filter: any =
    conditions.length === 0 ? undefined :
    conditions.length === 1 ? conditions[0] :
    { and: conditions }

  const response = await withRetry(() => notion.databases.query({
    database_id: getDbId(),
    filter,
    sorts: [
      { property: 'priority', direction: 'descending' },
      { timestamp: 'created_time', direction: 'descending' },
    ],
    page_size: limit,
  }))

  return response.results.map(notionPageToPost)
}

function getLeastRepresentedType(balance: QueueBalance): SourceType {
  const counts: Record<string, number> = {
    dev_log: balance.dev_log,
    ai_news: balance.ai_news,
    insight: balance.insight,
    article: balance.article,
  }
  const total = balance.total || 1

  let worstType: SourceType = 'dev_log'
  let worstGap = -Infinity

  for (const [type, target] of Object.entries(TARGET_RATIO)) {
    if (target === 0) continue
    const actual = (counts[type] ?? 0) / total
    const gap = target - actual
    if (gap > worstGap) {
      worstGap = gap
      worstType = type as SourceType
    }
  }
  return worstType
}

export async function getApprovedPosts(
  limit: number,
  balance: QueueBalance
): Promise<XPost[]> {
  const allApproved = await getPosts({ status: 'approved', limit: 100 })
  if (allApproved.length === 0) return []

  const priorityType = getLeastRepresentedType(balance)
  const prioritized = allApproved.filter((p) => p.source_type === priorityType)
  const rest = allApproved.filter((p) => p.source_type !== priorityType)

  return [...prioritized, ...rest].slice(0, limit)
}

const MAX_DRAFT_POSTS = 200

export async function cleanupOldDrafts(max: number = MAX_DRAFT_POSTS): Promise<number> {
  const response = await notion.databases.query({
    database_id: getDbId(),
    filter: { property: 'status', select: { equals: 'draft' } },
    sorts: [{ timestamp: 'created_time', direction: 'ascending' }],
    page_size: max + 50,
  })

  const excess = response.results.length - max
  if (excess <= 0) return 0

  const toArchive = response.results.slice(0, excess) as Array<{ id: string }>
  await Promise.all(
    toArchive.map((page) => notion.pages.update({ page_id: page.id, archived: true }))
  )
  console.log(`[cleanupOldDrafts] ${excess}件の古いdraft投稿を削除しました`)
  return excess
}

// 重複防止つきリトライ（行の作成用）
// ・source_id が空ならリトライしない（重複を判定できないため1回だけ試行）
// ・2回目以降は作成前に同じ source_id の行を探し、あれば作成せずその行を返す
//   （1回目がNotion側で成功していたのに応答がタイムアウトした場合の二重作成を防ぐ）
export async function createWithDedupRetry<T>(
  sourceId: string | undefined,
  create: () => Promise<T>,
  findExisting: (sourceId: string) => Promise<T | null>,
  attempts = 3,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))
): Promise<T> {
  if (!sourceId || sourceId.trim() === '') return create()
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    if (i > 0) {
      const existing = await findExisting(sourceId)
      if (existing) return existing
    }
    try {
      return await create()
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) await sleep(1000 * 2 ** i)
    }
  }
  throw lastErr
}

// source_id が一致する行を1件返す（なければ null）
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function findPageBySourceId(sourceId: string): Promise<any | null> {
  const response = await withRetry(() => notion.databases.query({
    database_id: getDbId(),
    filter: {
      property: 'source_id',
      rich_text: { equals: sourceId },
    },
    page_size: 1,
  }))
  return response.results[0] ?? null
}

export async function createPost(
  data: Omit<XPost, 'notion_page_id' | 'created_at'>
): Promise<XPost> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const page = await createWithDedupRetry<any>(data.source_id, () => notion.pages.create({
    parent: { database_id: getDbId() },
    properties: {
      id: { title: [{ type: 'text', text: { content: data.id } }] },
      content: { rich_text: [{ type: 'text', text: { content: data.content.slice(0, 1900) } }] },
      source_type: { select: { name: data.source_type } },
      source_id: data.source_id
        ? { rich_text: [{ type: 'text', text: { content: data.source_id } }] }
        : { rich_text: [] },
      post_type: { select: { name: data.post_type } },
      priority: { number: data.priority },
      status: { select: { name: data.status } },
      ...(data.platform ? { platform: { select: { name: data.platform } } } : {}),
    },
  }), findPageBySourceId)

  return notionPageToPost(page)
}

export async function updatePostStatus(
  pageId: string,
  status: PostStatus,
  extra?: {
    buffered_at?: string
    buffer_post_id?: string
    posted_at?: string
    error_message?: string
  }
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const properties: any = {
    status: { select: { name: status } },
  }

  if (extra?.buffered_at) {
    properties['buffered_at'] = { date: { start: extra.buffered_at } }
  }
  if (extra?.buffer_post_id) {
    properties['buffer_post_id'] = { rich_text: [{ type: 'text', text: { content: extra.buffer_post_id } }] }
  }
  if (extra?.posted_at) {
    properties['posted_at'] = { date: { start: extra.posted_at } }
  }
  if (extra?.error_message) {
    properties['error_message'] = { rich_text: [{ type: 'text', text: { content: extra.error_message.slice(0, 1900) } }] }
  }

  await withRetry(() => notion.pages.update({ page_id: pageId, properties }))
}

export async function existsBySourceId(sourceId: string): Promise<boolean> {
  const response = await withRetry(() => notion.databases.query({
    database_id: getDbId(),
    filter: {
      property: 'source_id',
      rich_text: { equals: sourceId },
    },
    page_size: 1,
  }))
  return response.results.length > 0
}

export async function updatePost(
  pageId: string,
  data: Partial<Pick<XPost, 'content' | 'status' | 'priority' | 'post_type' | 'source_type'>>
): Promise<XPost> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const properties: any = {}

  if (data.content !== undefined) {
    properties['content'] = { rich_text: [{ type: 'text', text: { content: data.content.slice(0, 1900) } }] }
  }
  if (data.status !== undefined) {
    properties['status'] = { select: { name: data.status } }
  }
  if (data.priority !== undefined) {
    properties['priority'] = { number: data.priority }
  }
  if (data.post_type !== undefined) {
    properties['post_type'] = { select: { name: data.post_type } }
  }
  if (data.source_type !== undefined) {
    properties['source_type'] = { select: { name: data.source_type } }
  }

  const page = await withRetry(() => notion.pages.update({ page_id: pageId, properties }))
  return notionPageToPost(page)
}

// ページ本文（ブロック）のテキストを改行でつないで返す（段落・見出し・箇条書き）。
// content プロパティが空の行のフォールバック用（外部AIが本文をブロックに書いた場合）
export async function getPageBodyText(pageId: string): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const blocks: any[] = []
  let cursor: string | undefined
  do {
    const res = await withRetry(() => notion.blocks.children.list({
      block_id: pageId,
      start_cursor: cursor,
      page_size: 100,
    }))
    blocks.push(...res.results)
    cursor = res.has_more ? (res.next_cursor ?? undefined) : undefined
  } while (cursor)
  return extractBodyText(blocks)
}

// 一覧表示用：content が空の行だけ、ページ本文を取得して content を補う。
// content が入っている行は一切変更しない（content_source='property' を付けるだけ）。
// Notion API のレート制限（毎秒3回程度）に合わせて同時取得数を絞る。
export async function fillEmptyContentFromPageBody(
  posts: XPost[],
  fetchPageBody: (pageId: string) => Promise<string> = getPageBodyText,
  concurrency = 3
): Promise<XPost[]> {
  const result: XPost[] = posts.map((p) => ({
    ...p,
    content_source: isContentEmpty(p.content) ? 'empty' : 'property',
  }))
  const targets = result.filter((p) => p.content_source === 'empty')
  let next = 0
  const worker = async () => {
    while (next < targets.length) {
      const post = targets[next++]
      try {
        const body = await fetchPageBody(post.notion_page_id)
        if (!isContentEmpty(body)) {
          post.content = body
          post.content_source = 'page_body'
        }
      } catch (err) {
        console.error('[fillEmptyContentFromPageBody]', post.id, err instanceof Error ? err.message : err)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker))
  return result
}
