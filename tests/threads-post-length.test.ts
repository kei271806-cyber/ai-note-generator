// Threads投稿生成（generate-x-posts）の文字数制御テスト
// Gemini への通信は偽物に差し替える（外部には一切送信しない）
// 実行例: npx tsx --test tests/threads-post-length.test.ts
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

process.env.GEMINI_API_KEY = 'dummy-key-for-test'

import { GenerativeModel } from '@google/generative-ai'
import { POST } from '@/app/api/generate-x-posts/route'

const URL_50 = 'https://note.com/kein_ai/n/n1234567890abcdef12345' // 長さは下で計測
const original = GenerativeModel.prototype.generateContent
let lastPrompt = ''

function mockGemini(post: string) {
  ;(GenerativeModel.prototype as any).generateContent = async (prompt: string) => {
    lastPrompt = prompt
    return { response: { text: () => JSON.stringify({ post }) } }
  }
}
afterEach(() => { GenerativeModel.prototype.generateContent = original })

async function call(body: Record<string, unknown>) {
  const res = await POST({ json: async () => body } as any)
  return (await res.json()) as { success: boolean; post?: string; error?: string }
}

const sentence = '生成AIで副業を始めるなら、まず小さく試すのが近道です。'

test('短い本文: そのまま本文＋改行＋URLになる', async () => {
  mockGemini('フック\n・ポイント1\n続きはnoteで')
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.success, true)
  assert.equal(r.post, `フック\n・ポイント1\n続きはnoteで\n${URL_50}`)
})

test('プロンプトの本文上限 = 500 - (URL長 + 1)、プロンプトにURLを含めない', async () => {
  mockGemini('短文')
  await call({ article: '記事本文', noteUrl: URL_50 })
  const limit = 500 - (URL_50.length + 1)
  assert.ok(lastPrompt.includes(`上限${limit}文字`), 'プロンプトに本文上限が入っていない')
  assert.ok(!lastPrompt.includes(URL_50), 'プロンプトにURLが入っている')
})

test('長すぎる本文: 切り詰めてもURLは必ず末尾に残り、合計500字以内', async () => {
  mockGemini(sentence.repeat(30)) // 約800字
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.success, true)
  assert.ok(r.post!.endsWith(`\n${URL_50}`), 'URLが末尾にない')
  assert.ok(r.post!.length <= 500, `合計${r.post!.length}字`)
  const body = r.post!.slice(0, -(URL_50.length + 1))
  assert.ok(body.endsWith('。'), '句点で切れていない')
})

test('モデルがURLを書いてきても重複させない', async () => {
  mockGemini(`フック\n続きはnoteで\n${URL_50}`)
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.post!.split(URL_50).length - 1, 1, 'URLが重複している')
  assert.ok(r.post!.endsWith(URL_50))
})

test('ちょうど上限ぴったりの本文は切らない', async () => {
  const limit = 500 - (URL_50.length + 1)
  const exact = 'あ'.repeat(limit)
  mockGemini(exact)
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.post, `${exact}\n${URL_50}`)
  assert.equal(r.post!.length, 500)
})

test('URLなし: 本文のみ500字以内', async () => {
  mockGemini(sentence.repeat(30))
  const r = await call({ article: '記事本文' })
  assert.equal(r.success, true)
  assert.ok(r.post!.length <= 500)
  assert.ok(!r.post!.includes('https://'))
})

test('マークダウン記号（**太字**・見出し#）を除去する', async () => {
  mockGemini('## 見出し\n**大事なこと**はこれ\n続きはnoteで')
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.post, `見出し\n大事なことはこれ\n続きはnoteで\n${URL_50}`)
})

test('503のときは再試行して成功する', async () => {
  let calls = 0
  ;(GenerativeModel.prototype as any).generateContent = async () => {
    calls++
    if (calls === 1) throw new Error('[503 Service Unavailable] high demand')
    return { response: { text: () => JSON.stringify({ post: '短文' }) } }
  }
  const r = await call({ article: '記事本文', noteUrl: URL_50 })
  assert.equal(r.success, true)
  assert.equal(calls, 2)
})

test('記事本文なしは400', async () => {
  const res = await POST({ json: async () => ({}) } as any)
  assert.equal(res.status, 400)
})
