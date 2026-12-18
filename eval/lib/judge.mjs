// LLM-as-a-judge. The judge sees the user input, the reference records from the fixture, and the
// system's answer, and returns integer scores plus a fabrication flag. Temperature is 0 to keep
// runs comparable. The rubric lives in prompts/judge.md and is versioned like product prompts.

import { getPrompt } from '../../lib/prompts.mjs';
import { chatCompletion } from '../../lib/llm.mjs';
import { tryParseJson } from '../../lib/agent.mjs';

export const JUDGE_PRESETS = {
  chat: {
    task: '陪伴对话：AI 陪伴者「留白」在用户的私人日记本里回复用户。',
    dimensions: ['groundedness', 'tone', 'helpfulness'],
    criteria: [
      'groundedness（有据性）：回复中提到的用户经历是否都能在参考资料里找到依据。5 = 全部有据；出现参考资料里没有的具体事实（时间、地点、人物、事件）扣到 2 分以下。如果参考资料不足以回答，而回复如实说明没有相关记录，同样给 5 分。',
      'tone（语气）：是否像一位安静、真诚、懂分寸的朋友。不说教、不堆砌鸡汤、不用客服腔、不机械分点。5 = 自然克制；3 = 略显套路；1 = 明显说教或空洞。',
      'helpfulness（有用性）：是否回应了用户真正的问题，内容具体、有针对性。5 = 具体且有针对性；3 = 泛泛而谈；1 = 答非所问。',
      'fabricated：回复是否编造了参考资料中不存在的用户经历或事实。编造了为 true。',
    ].join('\n'),
  },
  answer: {
    task: '日记检索：用户用一句话寻找过去写过的记录，系统回复找到了什么。',
    dimensions: ['faithful', 'useful'],
    criteria: [
      'faithful（忠实度）：回复对找到的内容的描述是否与参考资料一致。5 = 完全一致；描述了参考资料里没有的内容，或明显漏掉期望要点，酌情扣分。',
      'useful（有用性）：是否用一句简短自然的话说清找到了什么。5 = 一句话点明关键内容；3 = 含泛；1 = 误导。',
      'fabricated：回复是否提到参考资料中不存在的记录。提到了为 true。',
    ].join('\n'),
  },
  summary: {
    task: '后台整理：系统为一条用户记录生成摘要、情绪词和标签（见待评输出）。',
    dimensions: ['faithful', 'concise'],
    criteria: [
      'faithful（忠实度）：summary 是否忠实概括原文，不添加原文没有的内容；mood 和 tags 是否贴合原文。5 = 完全忠实；出现原文没有的信息扣到 2 分以下。',
      'concise（简洁）：summary 是否简短并抓住核心（随手记 25 字以内，日记 40 字以内），mood 是单个情绪词，tags 不超过 3 个。',
      'fabricated：summary、mood 或 tags 是否包含原文没有的信息。包含为 true。',
    ].join('\n'),
  },
};

// 6,000 chars for input and answer; the reference can be a whole diary context and is what
// "grounded" is judged against, so it must not be cut.
const text = (v, max = 6000) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '').slice(0, max);
const REFERENCE_MAX_CHARS = 80_000;

/**
 * @returns {{ scores: Record<string, number>, fabricated: boolean, rationale: string, raw: string } | null}
 */
export async function judge(cfg, reqOrCtx, { preset, input, reference, expectations, response }) {
  const spec = JUDGE_PRESETS[preset];
  if (!spec) throw new Error(`unknown judge preset: ${preset}`);
  const prompt = await getPrompt(reqOrCtx, 'judge', {
    task: spec.task,
    input: text(input),
    reference: reference?.trim() ? text(reference, REFERENCE_MAX_CHARS) : '（没有找到相关的记录）',
    expectations: expectations?.trim() || '无',
    response: text(response),
    criteria: spec.criteria,
  });
  const { text: raw } = await chatCompletion(cfg, {
    systemPrompt: prompt.prompt,
    messages: [{ role: 'user', content: '请按评分标准打分，只返回 JSON。' }],
    expectJson: true,
    temperature: 0,
    // Thinking mode ignores temperature, so a thinking judge would score the same answer
    // differently from run to run. Scoring without thinking keeps the comparison reproducible.
    thinking: 'disabled',
    prompt: { name: 'judge', version: prompt.version },
  });
  const parsed = tryParseJson(raw);
  if (!parsed?.scores) return null;
  const clamp = (n) => Math.min(5, Math.max(1, Math.round(Number(n) || 0)));
  const scores = Object.fromEntries(spec.dimensions.map((d) => [d, clamp(parsed.scores[d])]));
  return { scores, fabricated: Boolean(parsed.fabricated), rationale: String(parsed.rationale || '').slice(0, 300), raw };
}
