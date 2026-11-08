// content フォールバックのテスト
// Notion・Buffer への通信はすべて偽物に差し替える（外部には一切送信しない）
// 実行例: npx tsx --test tests/refill-content-fallback.test.ts（tsx はプロジェクト未導入。npx が初回取得する）
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { refillOne, type RefillDeps } from '@/lib/buffer/scheduler'
import { addToBuffer } from '@/lib/buffer/client'
import { extractBodyText } from '@/lib/notion/content-fallback'
import { createWithDedupRetry, fillEmptyContentFromPageBody } from '@/lib/notion/posts'
import { normalizeBodyText } from '@/lib/notion/content-fallback'
import type { XPost } from '@/types'

// ダミー値（本物のキーではない）
process.env.BUFFER_API_KEY = 'dummy-key-for-test'
process.env.BUFFER_THREADS_CHANNEL_ID = 'dummy-threads-channel'

const realFetch = globalThis.fetch
let sentTexts: string[] = []

beforeEach(() => {
  sentTexts = []
  // Buffer API を偽物にする。送られた本文だけ記録して成功を返す
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    assert.equal(url, 'https://api.buffer.com')
    const { query } = JSON.parse(init.body)
    const m = /text: ("(?:[^"\\]|\\.)*")/.exec(query)
    assert.ok(m, 'createPost に text がない')
    sentTexts.push(JSON.parse(m[1]))
    return { ok: true, json: async () => ({ data: { createPost: { post: { id: 'buf_test_1' } } } }) }
  }) as unknown as typeof fetch
})
afterEach(() => { globalThis.fetch = realFetch })

function makePost(content: string): XPost {
  return {
    id: 'post_test', content, source_type: 'ai_news', post_type: 'AIニュース解説',
    priority: 5, status: 'approved', created_at: '2026-11-06T00:00:00Z',
    notion_page_id: 'page_test', platform: 'threads',
  }
}

type StatusCall = { pageId: string; status: string; extra?: Record<string, string | undefined> }

function makeDeps(body: string) {
  const statusCalls: StatusCall[] = []
  const bodyCalls: string[] = []
  const deps: RefillDeps = {
    addToBuffer, // 本物（トリミングを含む）。通信先 fetch は上で偽物化済み
    updatePostStatus: async (pageId, status, extra) => { statusCalls.push({ pageId, status, extra }) },
    getPageBodyText: async (pageId) => { bodyCalls.push(pageId); return body },
  }
  return { deps, statusCalls, bodyCalls }
}

test('パターン1: content あり → content をそのまま送り、本文ブロックは読まない', async () => {
  const { deps, statusCalls, bodyCalls } = makeDeps('使われないはずの本文')
  const ok = await refillOne(makePost('Gemini生成の本文'), 'threads', [], deps)
  assert.equal(ok, true)
  assert.deepEqual(sentTexts, ['Gemini生成の本文'])
  assert.equal(bodyCalls.length, 0)
  assert.equal(statusCalls[0].status, 'buffered')
  assert.equal(statusCalls[0].extra?.buffer_post_id, 'buf_test_1')
})

test('パターン2: content 空＋本文あり → 本文ブロックを使って送る', async () => {
  const { deps, statusCalls, bodyCalls } = makeDeps('1段落目\n2段落目')
  const ok = await refillOne(makePost(''), 'threads', [], deps)
  assert.equal(ok, true)
  assert.deepEqual(bodyCalls, ['page_test'])
  assert.deepEqual(sentTexts, ['1段落目\n2段落目'])
  assert.equal(statusCalls[0].status, 'buffered')
})

test('パターン2b: フォールバック本文にも Threads 500字トリミングが効く', async () => {
  const longBody = 'あ'.repeat(800)
  const { deps } = makeDeps(longBody)
  await refillOne(makePost(''), 'threads', [], deps)
  assert.equal(sentTexts.length, 1)
  assert.ok(sentTexts[0].length <= 500, `長さ ${sentTexts[0].length}`)
  assert.ok(sentTexts[0].endsWith('...'))
})

test('パターン3: content も本文も空 → Buffer に送らず failed / content empty', async () => {
  const { deps, statusCalls } = makeDeps('')
  const ok = await refillOne(makePost(''), 'threads', [], deps)
  assert.equal(ok, false)
  assert.equal(sentTexts.length, 0)
  assert.deepEqual(statusCalls, [{ pageId: 'page_test', status: 'failed', extra: { error_message: 'content empty' } }])
})

test('空白だけの content も空として扱う', async () => {
  const { deps, bodyCalls } = makeDeps('本文')
  await refillOne(makePost('  \n '), 'threads', [], deps)
  assert.deepEqual(bodyCalls, ['page_test'])
  assert.deepEqual(sentTexts, ['本文'])
})

// 本文ブロック抽出のテスト用ヘルパー
const blk = (type: string, t: string) => ({ type, [type]: { rich_text: [{ plain_text: t }] } })

test('本文ブロック抽出: 見出し・段落・箇条書き・番号付きを1行ずつつなぐ', () => {
  const blocks = [
    blk('heading_1', '大見出し'),
    blk('paragraph', '導入文'),
    { type: 'paragraph', paragraph: { rich_text: [{ plain_text: '太字' }, { plain_text: 'と通常' }] } },
    blk('bulleted_list_item', 'ポイントA'),
    blk('bulleted_list_item', 'ポイントB'),
    blk('heading_3', '手順'),
    blk('numbered_list_item', '最初'),
    blk('numbered_list_item', '次'),
    { type: 'image', image: {} },
    blk('numbered_list_item', '番号は振り直し'),
  ]
  assert.equal(
    extractBodyText(blocks),
    '大見出し\n導入文\n太字と通常\n・ポイントA\n・ポイントB\n手順\n1. 最初\n2. 次\n1. 番号は振り直し'
  )
})

test('パターン4: content 空＋本文が箇条書きのみ → 箇条書きを本文として送る', async () => {
  const body = extractBodyText([
    blk('bulleted_list_item', 'Claudeの新機能が公開'),
    blk('bulleted_list_item', '副業の資料作成が速くなる'),
  ])
  const { deps, statusCalls } = makeDeps(body)
  const ok = await refillOne(makePost(''), 'threads', [], deps)
  assert.equal(ok, true)
  assert.deepEqual(sentTexts, ['・Claudeの新機能が公開\n・副業の資料作成が速くなる'])
  assert.equal(statusCalls[0].status, 'buffered')
})

// ---- createPost の重複防止つきリトライ ----
const noSleep = async () => {}

test('作成リトライ: 1回目で成功 → 重複確認はしない', async () => {
  let creates = 0, finds = 0
  const r = await createWithDedupRetry('src_1', async () => { creates++; return 'new' },
    async () => { finds++; return null }, 3, noSleep)
  assert.equal(r, 'new'); assert.equal(creates, 1); assert.equal(finds, 0)
})

test('作成リトライ: 1回目失敗・実は作成済み → 2回目前の確認で既存行を返し、作成しない', async () => {
  let creates = 0
  const r = await createWithDedupRetry('src_1',
    async () => { creates++; throw new Error('timeout') },
    async (sid) => (sid === 'src_1' ? 'existing' : null), 3, noSleep)
  assert.equal(r, 'existing'); assert.equal(creates, 1)
})

test('作成リトライ: 1回目失敗・未作成 → 確認後に再作成して成功', async () => {
  let creates = 0, finds = 0
  const r = await createWithDedupRetry('src_1',
    async () => { creates++; if (creates === 1) throw new Error('timeout'); return 'new' },
    async () => { finds++; return null }, 3, noSleep)
  assert.equal(r, 'new'); assert.equal(creates, 2); assert.equal(finds, 1)
})

test('作成リトライ: 3回とも失敗 → 最後のエラーを投げる', async () => {
  let creates = 0
  await assert.rejects(
    createWithDedupRetry('src_1', async () => { creates++; throw new Error(`fail${creates}`) },
      async () => null, 3, noSleep),
    /fail3/)
  assert.equal(creates, 3)
})

test('作成リトライ: source_id が空 → リトライせず1回の失敗でエラー', async () => {
  for (const sid of [undefined, '', '  ']) {
    let creates = 0, finds = 0
    await assert.rejects(
      createWithDedupRetry(sid, async () => { creates++; throw new Error('timeout') },
        async () => { finds++; return 'existing' }, 3, noSleep),
      /timeout/)
    assert.equal(creates, 1); assert.equal(finds, 0)
  }
})

// ---- 確認・承認画面用：一覧の content 補完 ----
test('一覧補完: content ありは変更せず、空の行だけページ本文で補い、両方空は empty', async () => {
  const mk = (id: string, content: string) => ({ ...makePost(content), id, notion_page_id: `page_${id}` })
  const bodies: Record<string, string> = { page_b: '本文B1\n本文B2', page_c: '' }
  const fetched: string[] = []
  const out = await fillEmptyContentFromPageBody(
    [mk('a', 'Geminiの本文'), mk('b', ''), mk('c', '')],
    async (pid) => { fetched.push(pid); return bodies[pid] ?? '' }
  )
  assert.deepEqual(fetched.sort(), ['page_b', 'page_c'])   // content ありの行は本文ブロックを読まない
  assert.equal(out[0].content, 'Geminiの本文'); assert.equal(out[0].content_source, 'property')
  assert.equal(out[1].content, '本文B1\n本文B2'); assert.equal(out[1].content_source, 'page_body')
  assert.equal(out[2].content, ''); assert.equal(out[2].content_source, 'empty')
})

test('一覧補完: ページ本文の取得に失敗しても一覧全体は返す（その行は empty）', async () => {
  const out = await fillEmptyContentFromPageBody([makePost('')], async () => { throw new Error('notion down') })
  assert.equal(out.length, 1); assert.equal(out[0].content_source, 'empty')
})

test('本文の整形: 段落の改行は保持し、前後の空白と3行以上の空行だけ整える', () => {
  assert.equal(normalizeBodyText('\n\n 一段落目  \n二段落目\n\n\n\n三段落目\u3000\r\n\n'), '一段落目\n二段落目\n\n三段落目')
  assert.equal(normalizeBodyText('A\nB\n\nC'), 'A\nB\n\nC')
})
