import { getBufferQueueCount, addToBuffer, isChannelConfigured } from './client'
import { getApprovedPosts, updatePostStatus, getPageBodyText } from '@/lib/notion/posts'
import { resolvePostContent } from '@/lib/notion/content-fallback'
import { getQueueBalance } from '@/lib/queue/balance'
import type { Platform, XPost } from '@/types'

const BUFFER_MIN_COUNT = 3
const BUFFER_TARGET = 6

export interface RefillDeps {
  addToBuffer: typeof addToBuffer
  updatePostStatus: typeof updatePostStatus
  getPageBodyText: typeof getPageBodyText
}

const defaultDeps: RefillDeps = { addToBuffer, updatePostStatus, getPageBodyText }

// 承認済み投稿1件をBufferへ登録する。
// content が空ならページ本文で代替し、それも空なら Buffer に送らず failed にする。
export async function refillOne(
  post: XPost,
  platform: Platform,
  log: string[],
  deps: RefillDeps = defaultDeps
): Promise<boolean> {
  try {
    const resolved = await resolvePostContent(post, deps.getPageBodyText)
    if (!resolved.ok) {
      await deps.updatePostStatus(post.notion_page_id, 'failed', { error_message: 'content empty' })
      log.push(`[${platform}] ✗ スキップ: ${post.id} - content empty`)
      return false
    }
    if (resolved.source === 'page_body') {
      log.push(`[${platform}] content 空のためページ本文を使用: ${post.id}`)
    }
    const { id } = await deps.addToBuffer(resolved.content, platform)
    await deps.updatePostStatus(post.notion_page_id, 'buffered', {
      buffered_at: new Date().toISOString(),
      buffer_post_id: id,
    })
    log.push(`[${platform}] ✓ 追加: ${post.id}`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : '不明なエラー'
    await deps.updatePostStatus(post.notion_page_id, 'failed', { error_message: msg })
    log.push(`[${platform}] ✗ 失敗: ${post.id} - ${msg}`)
    return false
  }
}

async function refillPlatform(
  platform: Platform,
  balance: ReturnType<typeof getQueueBalance> extends Promise<infer T> ? T : never,
  log: string[]
): Promise<number> {
  if (!isChannelConfigured(platform)) {
    log.push(`[${platform}] スキップ: BUFFER_${platform.toUpperCase()}_CHANNEL_ID が未設定`)
    return 0
  }

  const { pending_count, error } = await getBufferQueueCount(platform)
  if (error) {
    log.push(`[${platform}] Buffer件数取得エラー: ${error}`)
  }
  log.push(`[${platform}] Buffer残数: ${pending_count}`)

  if (pending_count >= BUFFER_MIN_COUNT) {
    log.push(`[${platform}] 補充不要（${pending_count} >= ${BUFFER_MIN_COUNT}）`)
    return 0
  }

  const toRefill = BUFFER_TARGET - pending_count
  const allApproved = await getApprovedPosts(toRefill * 2, balance)
  const posts = allApproved.filter((p) => (p.platform ?? 'threads') === platform).slice(0, toRefill)

  if (posts.length === 0) {
    log.push(`[${platform}] 承認済み投稿なし`)
    return 0
  }

  let refilled = 0
  for (const post of posts) {
    if (await refillOne(post, platform, log)) refilled++
  }
  return refilled
}

export async function runRefillWorker(): Promise<{ refilled: number; log: string[] }> {
  const log: string[] = []
  const balance = await getQueueBalance()
  log.push(`キューバランス: dev_log=${balance.dev_log} ai_news=${balance.ai_news} insight=${balance.insight} article=${balance.article}`)

  const [threadsCount, xCount] = await Promise.all([
    refillPlatform('threads', balance, log),
    refillPlatform('x', balance, log),
  ])

  return { refilled: threadsCount + xCount, log }
}
