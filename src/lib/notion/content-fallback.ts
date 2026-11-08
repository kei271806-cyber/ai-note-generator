import type { XPost } from '@/types'

// content が空文字・未設定・空白のみなら「空」とみなす
export function isContentEmpty(content: string | undefined | null): boolean {
  return !content || content.trim() === ''
}

// ページ本文ブロックから本文テキストを組み立てる。
// 対象: 段落・見出し(1〜3)・箇条書き（先頭「・」）・番号付きリスト（先頭「1. 」）
// 1ブロック1行で改行でつなぐ。番号は連続する番号付きリストごとに1から振り直す。
// 子ブロック（入れ子のリスト等）は取得しない。
const TEXT_BLOCK_TYPES = [
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
] as const

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function richTextOf(block: any): string {
  return (block?.[block.type]?.rich_text ?? [])
    .map((t: { plain_text?: string }) => t.plain_text ?? '')
    .join('')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractBodyText(blocks: any[]): string {
  const lines: string[] = []
  let number = 0
  for (const b of blocks) {
    if (!TEXT_BLOCK_TYPES.includes(b?.type)) {
      number = 0
      continue
    }
    const text = richTextOf(b)
    if (b.type === 'numbered_list_item') {
      number++
      lines.push(`${number}. ${text}`)
      continue
    }
    number = 0
    if (b.type === 'bulleted_list_item') lines.push(`・${text}`)
    else lines.push(text)
  }
  return normalizeBodyText(lines.join('\n'))
}

// 本文の整形：改行（段落区切り）は保持し、次だけを整える
// ・CRLF → LF、各行末の空白を除去
// ・3行以上続く空行を1つの空行にまとめる
// ・先頭と末尾の空白・空行を除去
export function normalizeBodyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u3000]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export type ResolvedContent =
  | { ok: true; content: string; source: 'property' | 'page_body' }
  | { ok: false; reason: 'content empty' }

// content プロパティに値があればそのまま使う（既存の動作を変えない）。
// 空のときだけページ本文を取得して代わりに使う。
export async function resolvePostContent(
  post: Pick<XPost, 'content' | 'notion_page_id'>,
  fetchPageBody: (pageId: string) => Promise<string>
): Promise<ResolvedContent> {
  if (!isContentEmpty(post.content)) {
    return { ok: true, content: post.content, source: 'property' }
  }
  const body = await fetchPageBody(post.notion_page_id)
  if (isContentEmpty(body)) {
    return { ok: false, reason: 'content empty' }
  }
  return { ok: true, content: body, source: 'page_body' }
}
