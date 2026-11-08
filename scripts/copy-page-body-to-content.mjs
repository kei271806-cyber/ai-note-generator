/**
 * scripts/copy-page-body-to-content.mjs
 *
 * Posts DB で「status=draft かつ content が空」の行について、ページ本文（ブロック）を
 * content プロパティへコピーする（Muse 等、Notion MCP 経由で登録された行の補修用）。
 *
 * ・標準は確認のみ（何も書き込まない）。--apply を付けたときだけ書き込む
 * ・書き込むのは content プロパティだけ。status など他のプロパティは変更しない
 * ・draft 以外（approved / buffered / posted / failed / rejected など）は対象外
 * ・本文の組み立ては src/lib/notion/content-fallback.ts と同じ処理を使う
 *
 * 実行（プロジェクトのフォルダで）:
 *   確認のみ:  node --experimental-strip-types scripts/copy-page-body-to-content.mjs
 *   書き込み:  node --experimental-strip-types scripts/copy-page-body-to-content.mjs --apply
 */
import { readFileSync } from 'node:fs'

const { extractBodyText } = await import('../src/lib/notion/content-fallback.ts')

const env = Object.fromEntries(
  readFileSync('.env.local', 'utf-8')
    .split(/\r?\n/)
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => {
      const i = l.indexOf('=')
      return [l.slice(0, i), l.slice(i + 1).trim().replace(/^"|"$/g, '').replace(/^﻿/, '')]
    })
)
const DB = env.NOTION_POSTS_DB_ID
const KEY = env.NOTION_API_KEY
if (!DB || !KEY) {
  console.error('.env.local に NOTION_POSTS_DB_ID / NOTION_API_KEY がありません')
  process.exit(1)
}
const APPLY = process.argv.includes('--apply')
const H = { Authorization: `Bearer ${KEY}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' }

async function notion(path, init = {}) {
  const res = await fetch(`https://api.notion.com/v1/${path}`, { ...init, headers: H })
  const json = await res.json()
  if (!res.ok) throw new Error(`Notion API ${res.status} ${json.code}: ${json.message}`)
  return json
}

const plain = (rt) => (rt ?? []).map((t) => t.plain_text).join('')

// 対象：status=draft かつ content が空
const pages = []
let cursor
do {
  const r = await notion(`databases/${DB}/query`, {
    method: 'POST',
    body: JSON.stringify({
      filter: {
        and: [
          { property: 'status', select: { equals: 'draft' } },
          { property: 'content', rich_text: { is_empty: true } },
        ],
      },
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    }),
  })
  pages.push(...r.results)
  cursor = r.has_more ? r.next_cursor : undefined
} while (cursor)

console.log(`${APPLY ? '【書き込みモード】' : '【確認のみ】'} 対象（draft かつ content 空）: ${pages.length}件\n`)

let copied = 0
for (const page of pages) {
  const id = plain(page.properties.id?.title) || page.id
  // 念のため取得後にも再確認（直前に別の処理で変わっていたら触らない）
  if (page.properties.status?.select?.name !== 'draft' || plain(page.properties.content?.rich_text).trim() !== '') {
    console.log(`- ${id}: スキップ（対象条件を満たさない）`)
    continue
  }
  const blocks = []
  let bc
  do {
    const r = await notion(`blocks/${page.id}/children?page_size=100${bc ? `&start_cursor=${bc}` : ''}`)
    blocks.push(...r.results)
    bc = r.has_more ? r.next_cursor : undefined
  } while (bc)
  const body = extractBodyText(blocks)
  if (!body) {
    console.log(`- ${id}: ページ本文も空のためスキップ`)
    continue
  }
  console.log(`- ${id}: ${body.length}字「${body.slice(0, 30).replace(/\n/g, ' ')}…」`)
  if (!APPLY) continue

  // Notion のテキストは1要素2000字までなので分割して書く
  const chunks = body.match(/[\s\S]{1,2000}/g)
  const updated = await notion(`pages/${page.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ properties: { content: { rich_text: chunks.map((c) => ({ type: 'text', text: { content: c } })) } } }),
  })
  const ok = plain(updated.properties.content?.rich_text) === body
  console.log(`    → content へコピー: ${ok ? '成功（読み直して一致）' : '不一致'}`)
  if (ok) copied++
}

if (APPLY) console.log(`\n完了: ${copied}件を content へコピーしました`)
else console.log('\n書き込むには --apply を付けて実行してください')
