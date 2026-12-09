/**
 * lib/gemini.ts
 * Google Gemini API を使ってテーマ生成・記事生成を行うモジュール
 * プロンプトはチャンネルごとに channels.ts で管理
 */

import { GoogleGenerativeAI } from "@google/generative-ai";
import { THEME_AXES } from "./channels";

export interface GeneratedArticle {
  titles: string[];
  article: string;
}

// Gemini クライアントを初期化
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY!);

/**
 * 503エラー時に自動リトライするラッパー
 */
async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const isRetryable =
        error instanceof Error &&
        (error.message.includes("503") || error.message.includes("Service Unavailable"));

      if (isRetryable && attempt < maxRetries) {
        const waitMs = attempt * 3000;
        console.log(`[Gemini] 503エラー。${waitMs / 1000}秒後にリトライ (${attempt}/${maxRetries - 1})...`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      } else {
        throw error;
      }
    }
  }
  throw new Error("リトライ上限に達しました");
}

/** 文字バイグラムの集合 */
function bigrams(text: string): Set<string> {
  const t = text.replace(/[\s、。・「」『』（）()【】,.!！?？]/g, "");
  const set = new Set<string>();
  for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
  return set;
}

/** 2つのテキストの類似度（Jaccard係数, 0〜1） */
function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  a.forEach((x) => {
    if (b.has(x)) inter++;
  });
  return inter / (a.size + b.size - inter);
}

/** 候補のうち、禁止表現を含まず、過去テーマ全件との最大類似度が最も低いものを選ぶ */
function pickMostNovel(candidates: string[], pastThemes: string[]): string {
  const pastGrams = pastThemes.map(bigrams);
  const allowed = candidates.filter(
    (c) => !THEME_AXES.bannedPhrases.some((p) => c.includes(p))
  );
  const base = allowed.length > 0 ? allowed : candidates;
  // 長すぎる候補（90文字超）は、他に候補があれば外す
  const short = base.filter((c) => c.length <= 90);
  const pool = short.length > 0 ? short : base;
  let best = pool[0];
  let bestScore = Infinity;
  for (const c of pool) {
    const g = bigrams(c);
    const score = pastGrams.reduce((m, pg) => Math.max(m, similarity(g, pg)), 0);
    console.log(`[Gemini] 候補(類似度${score.toFixed(2)}): ${c}`);
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * テーマを1つ生成する
 * @param pastThemes - 過去のテーマ一覧（新しい順。重複を避けるために渡す）
 * @param themePrompt - チャンネルごとのテーマ生成プロンプト
 *
 * themePrompt に {articleType} を含むチャンネルは、企画軸を順番に割り当て、
 * 5候補から過去テーマと最も被らない1件を選ぶ。
 * 含まないチャンネルは従来どおり（直近30件を渡して1件生成）。
 */
export async function generateTheme(
  pastThemes: string[],
  themePrompt: string
): Promise<string> {
  const useAxes = themePrompt.includes("{articleType}");
  const model = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    generationConfig: useAxes ? { temperature: 1.1 } : undefined,
  });

  let prompt: string;
  if (useAxes) {
    const n = pastThemes.length;
    const { articleTypes, readerStages, incomeModels } = THEME_AXES;
    const articleType = articleTypes[n % articleTypes.length];
    const readerStage = readerStages[n % readerStages.length];
    const incomeModel = incomeModels[n % incomeModels.length];
    console.log(`[Gemini] 企画軸: ${articleType} / ${readerStage} / ${incomeModel}`);

    const usedTopics =
      pastThemes.length > 0
        ? pastThemes.slice(0, 50).map((t) => `・${t}`).join("\n")
        : "（なし）";

    prompt = themePrompt
      .replace("{articleType}", articleType)
      .replace("{readerStage}", readerStage)
      .replace("{incomeModel}", incomeModel)
      .replace("{usedTopics}", usedTopics);
  } else {
    const recentThemes = pastThemes.slice(0, 30);
    const pastThemesText =
      recentThemes.length > 0
        ? `\n\n【過去に生成したテーマ（重複禁止）】\n${recentThemes
            .map((t, i) => `${i + 1}. ${t}`)
            .join("\n")}`
        : "";
    prompt = `${themePrompt}${pastThemesText}`;
  }

  try {
    const result = await withRetry(() => model.generateContent(prompt));
    const text = result.response.text().trim();

    const lines = text
      .split("\n")
      .map((l) => l.replace(/^\s*(?:[・\-\*\#]+|\d+[\.．、)）])\s*/, "").trim())
      .filter((l) => l.length >= 5);

    if (lines.length === 0) {
      throw new Error("Gemini からテーマが返ってきませんでした");
    }

    const theme = useAxes ? pickMostNovel(lines, pastThemes) : lines[0];
    console.log("[Gemini] テーマ生成成功:", theme);
    return theme;
  } catch (error) {
    console.error("[Gemini] テーマ生成エラー:", error);
    throw error;
  }
}

/**
 * タイトル案3つと記事本文を生成する
 * @param theme - 記事のテーマ
 * @param titleSystemPrompt - チャンネルごとのタイトル生成プロンプト
 * @param articleSystemPrompt - チャンネルごとの記事生成プロンプト
 */
export async function generateArticle(
  theme: string,
  titleSystemPrompt: string,
  articleSystemPrompt: string
): Promise<GeneratedArticle> {

  // ── Step 1: タイトル案を生成 ──
  const titleModel = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    systemInstruction: titleSystemPrompt,
  });

  const titlesResult = await withRetry(() =>
    titleModel.generateContent(
      `テーマ：${theme}\n\n上記テーマでnoteのタイトル案を3つ作成してください。`
    )
  );
  const titlesText = titlesResult.response.text().trim();

  console.log("[Gemini] タイトル生成完了");

  const titles = titlesText
    .split("\n")
    .map((line) => line.replace(/^\d+\.\s*/, "").trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);

  if (titles.length === 0) {
    titles.push(
      `${theme}の完全ガイド`,
      `初心者向け！${theme}入門`,
      `【実践】${theme}を始める方法`
    );
  }

  console.log("[Gemini] タイトル:", titles[0]);

  // ── Step 2: 記事本文を生成 ──
  const articleModel = genAI.getGenerativeModel({
    model: "gemini-2.5-flash",
    systemInstruction: articleSystemPrompt,
  });

  const articleResult = await withRetry(() =>
    articleModel.generateContent(
      `テーマ：${theme}\n\n上記テーマでnote記事を書いてください。`
    )
  );
  const article = articleResult.response.text().trim();

  console.log("[Gemini] 記事生成完了. 文字数:", article.length);

  return { titles, article };
}
