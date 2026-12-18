// Markdown reports regenerated from every saved run of a dataset, so v1 and v2 (or two prompt
// versions) end up side by side without any manual step.

const PCT = (v) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(0)}%`);
const NUM = (digits) => (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(digits));
// requestBytes is measured in bytes.
const KB = (v) => (v === null || v === undefined ? '—' : (v / 1024).toFixed(1));
const CNY = (v) => (v === null || v === undefined ? '—' : `¥${Number(v).toFixed(4)}`);

// Runs are stored in UTC; readers want the time they saw on their own clock.
export function localStamp(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(5, 16).replace('T', ' ');
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// '' (or absent on older runs) means the provider default was used.
const THINKING = { enabled: '开', disabled: '关' };
const thinkingLabel = (run) => THINKING[run.thinking] || '默认';
// Only runs that switched thinking explicitly get a marker, so older reports keep their columns.
const thinkingMark = (run) => (THINKING[run.thinking] ? ` / 思考${THINKING[run.thinking]}` : '');

// metric key, label, formatter, higher-is-better
export const METRIC_META = {
  recall: ['Recall@k：期望记录被找回的比例', PCT, true],
  precision: ['Precision：返回结果里相关的比例', PCT, true],
  noise: ['平均无关结果数', NUM(2), false],
  hallucinated: ['平均幻觉记录数（返回了不存在的 id）', NUM(2), false],
  recall_cases: ['完全找全的用例比例', PCT, true],
  'judge.overall': ['评审总分（各维度均分，1–5）', NUM(2), true],
  'judge.groundedness': ['评审：有据性（1–5）', NUM(2), true],
  'judge.tone': ['评审：语气（1–5）', NUM(2), true],
  'judge.helpfulness': ['评审：有用性（1–5）', NUM(2), true],
  'judge.faithful': ['评审：忠实度（1–5）', NUM(2), true],
  'judge.useful': ['评审：有用性（1–5）', NUM(2), true],
  'judge.concise': ['评审：简洁（1–5）', NUM(2), true],
  fabricated_rate: ['编造比例（评审判定）', PCT, false],
  mention_hit: ['命中期望要点的用例比例', PCT, true],
  proposal_recall: ['待办提议召回', PCT, true],
  spurious_proposals: ['平均多余待办提议数', NUM(2), false],
  tool_calls: ['平均工具调用次数', NUM(2), null],
  no_tool_ok: ['闲聊不调工具的用例比例', PCT, true],
  todo_recall: ['待办提取召回', PCT, true],
  todo_precision: ['待办提取准确', PCT, true],
  todo_f1: ['待办提取 F1', PCT, true],
  valid_rate: ['字段合规比例', PCT, true],
  summary_ok: ['摘要长度合规比例', PCT, true],
  tags_ok: ['标签数量合规比例', PCT, true],
  latencyMs: ['平均延迟（毫秒）', NUM(0), false],
  modelCalls: ['平均模型调用次数', NUM(2), false],
  tokens: ['平均 token（每次请求）', NUM(0), false],
  costCny: ['平均费用估算（元 / 次请求，按 AI_PRICE_IN / AI_PRICE_OUT）', CNY, false],
  requestBytes: ['平均请求体大小（KB）', KB, null],
  error_rate: ['失败率', PCT, false],
};

const PRIMARY = { recall: 'recall', chat: 'judge.overall', todo: 'todo_f1', organize: 'judge.overall' };
const cell = (run, key) => {
  const [label, fmt] = METRIC_META[key] || [key, String];
  return fmt(run.aggregate?.[key]);
};

export function renderDatasetReport(dataset, runs) {
  const sorted = [...runs].sort((a, b) => a.finishedAt.localeCompare(b.finishedAt));
  const head = `# 评测报告 · ${dataset}

> 由 \`npm run eval\` 自动生成，每次运行追加为一列。数字来自真实模型调用，会有波动，比较时请看趋势而不是个位数的差异。
`;
  if (sorted.length === 0) return `${head}\n还没有运行记录。\n`;

  const columns = sorted.map((r) => `${r.impl} / ${r.label}${thinkingMark(r)} / ${localStamp(r.finishedAt)}`);
  const table = [['指标', ...columns]];
  for (const key of Object.keys(METRIC_META)) {
    if (!sorted.some((r) => r.aggregate?.[key] !== undefined)) continue;
    table.push([METRIC_META[key][0], ...sorted.map((r) => cell(r, key))]);
  }

  const runHeader = sorted.map((r, i) => `${r.impl}（${r.label}）`).join(' | ');
  const caseHeader = ['用例', '考察点', ...sorted.map((r) => `${r.impl}·${r.label}`)];
  const cases = [caseHeader];
  const ids = [...new Set(sorted.flatMap((r) => r.cases.map((c) => c.id)))];
  for (const id of ids) {
    const first = sorted.find((r) => r.cases.some((c) => c.id === id))?.cases.find((c) => c.id === id);
    const row = [id, first?.probe || ''];
    for (const r of sorted) {
      const c = r.cases.find((x) => x.id === id);
      if (!c) {
        row.push('—');
      } else if (!c.ok) {
        row.push(`✗ ${c.error || '失败'}`);
      } else {
        const [label, fmt] = METRIC_META[PRIMARY[dataset]] || [PRIMARY[dataset], String];
        row.push(fmt(c.metrics?.[PRIMARY[dataset]]));
      }
    }
    cases.push(row);
  }

  const notes = sorted.map((r) => `- **${r.impl} / ${r.label}**：模型 \`${r.model}\`，思考：${thinkingLabel(r)}，${r.cases.length} 个用例，${r.langfuse ? `[Langfuse 实验](${r.langfuse})` : '未上报 Langfuse'}`);
  return `${head}
## 运行

${notes.join('\n')}

## 汇总指标

${mdTable(table)}

## 逐用例（${METRIC_META[PRIMARY[dataset]]?.[0] || PRIMARY[dataset]}）

${mdTable(cases)}

## 评审摘录（最近一次运行）

${judgeNotes(sorted.at(-1))}
`;
}

function judgeNotes(run) {
  if (!run) return '无。';
  const lines = [];
  for (const c of run.cases) {
    if (c.judge?.rationale) lines.push(`- **${c.id}** ${c.judge.rationale}${c.judge.fabricated ? ' ⚠️ 判定编造' : ''}`);
  }
  return lines.length ? lines.join('\n') : '无。';
}

export function renderSummary(all) {
  const rows = [['数据集', '实现', 'Prompt 标签', '思考', '时间', '主指标', 'token', '费用', '延迟', 'Langfuse']];
  for (const { dataset, runs } of all) {
    for (const r of [...runs].sort((a, b) => a.finishedAt.localeCompare(b.finishedAt))) {
      rows.push([
        dataset,
        r.impl,
        r.label,
        thinkingLabel(r),
        localStamp(r.finishedAt),
        cell(r, PRIMARY[dataset]),
        cell(r, 'tokens'),
        cell(r, 'costCny'),
        cell(r, 'latencyMs'),
        r.langfuse ? `[查看](${r.langfuse})` : '—',
      ]);
    }
  }
  return `# 评测总览

> 由 \`npm run eval\` 自动生成。

${mdTable(rows)}
`;
}

function mdTable(rows) {
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  const line = (r) => `| ${pad(r).map((c) => String(c).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [line(rows[0]), `| ${Array(width).fill('---').join(' | ')} |`, ...rows.slice(1).map(line)].join('\n');
}
