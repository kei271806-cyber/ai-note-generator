import { GoogleGenerativeAI } from '@google/generative-ai'
import { buildMemoToPostPrompt } from './prompts/memo-to-post'
import { buildMemoToXPostPrompt } from './prompts/memo-to-x-post'
import type { PostType, SourceType } from '@/types'

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!)

async function generate(prompt: string): Promise<string> {
  const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' })
  const result = await model.generateContent(prompt)
  return result.response.text().trim()
}

export async function convertMemoToPost(
  memo: string,
  postType: PostType,
  sourceType: SourceType
): Promise<string> {
  return generate(buildMemoToPostPrompt(memo, postType, sourceType))
}

export async function convertMemoToXPost(
  memo: string,
  postType: PostType,
  sourceType: SourceType
): Promise<string> {
  return generate(buildMemoToXPostPrompt(memo, postType, sourceType))
}

export async function convertMemoBoth(
  memo: string,
  postType: PostType,
  sourceType: SourceType
): Promise<{ threads: string; x: string }> {
  const [threads, x] = await Promise.all([
    convertMemoToPost(memo, postType, sourceType),
    convertMemoToXPost(memo, postType, sourceType),
  ])
  return { threads, x }
}
