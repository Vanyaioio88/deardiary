// Agent tools. The model only ever sees the JSON schemas; each call is executed here against the
// in-request memory index. Read tools are side-effect free. The one write-shaped tool,
// propose_todo, only records a proposal — the browser adds the todo after the user confirms.

export const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'search_memory',
      description: '在用户的日记和随手记里按关键词、情绪、标签或时间范围查找相关记录，返回摘要和片段。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词，用简短的中文词，例如"失眠 跑步"' },
          mood: { type: 'string', description: '按情绪词精确筛选，如 平静、开心、疲惫、焦虑' },
          tag: { type: 'string', description: '按主题标签筛选' },
          since: { type: 'string', description: '起始日期 YYYY-MM-DD（含）' },
          until: { type: 'string', description: '结束日期 YYYY-MM-DD（含）' },
          limit: { type: 'integer', description: '最多返回几条，默认 5，最多 8' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_records',
      description: '读取指定记录的完整原文，用于确认 search_memory 的命中结果是否真的相关。',
      parameters: {
        type: 'object',
        properties: {
          entryIds: { type: 'array', items: { type: 'string' }, description: '随手记 id，最多 6 个' },
          diaryIds: { type: 'array', items: { type: 'string' }, description: '长篇日记 id，最多 3 篇' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_todos',
      description: '查看用户的待办事项。',
      parameters: {
        type: 'object',
        properties: { status: { type: 'string', enum: ['open', 'done', 'all'], description: 'open=未完成（默认），done=已完成，all=全部' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_todo',
      description: '当用户提到自己打算做、需要做某件事时，提议把它加入待办。只是提议，用户确认后才会加入清单。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '待办内容，一句简短的行动项，不超过 40 字' },
          reason: { type: 'string', description: '一句话说明为什么提议这条待办' },
        },
        required: ['text'],
      },
    },
  },
];

export const READ_TOOL_NAMES = ['search_memory', 'read_records', 'list_todos'];
export const CHAT_TOOL_NAMES = [...READ_TOOL_NAMES, 'propose_todo'];

export function toolSchemas(names) {
  return TOOL_SCHEMAS.filter((t) => names.includes(t.function.name));
}

const str = (v) => (typeof v === 'string' ? v.trim() : '');
const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : []);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const suffix = () => Math.random().toString(36).slice(2, 8);

function monthLabel(records) {
  const months = new Set(records.map((r) => (r.date || '').slice(5, 7)).filter((m) => m >= '01' && m <= '12'));
  return months.size === 1 ? ` ${[...months][0].replace(/^0/, '')} 月` : '';
}

/**
 * Build the executor handed to runAgent: (call) -> { result, label, proposal? }.
 * `result` is what the model sees; `label` is the human-readable step shown in the chat UI.
 */
export function createToolRunner({ index, proposals = [], today } = {}) {
  const normalize = (text) => str(text).toLowerCase().replace(/[\s。！？!?，,、.]+/g, '');

  return function run(call) {
    const args = (call && typeof call.args === 'object' && call.args ? call.args : {});
    if (call?.args?._invalidArguments) {
      return { result: { error: '工具参数不是合法 JSON，请重新调用' }, label: '' };
    }

    switch (call?.name) {
      case 'search_memory': {
        if (!str(args.query) && !str(args.mood) && !str(args.tag)) {
          return { result: { error: '请提供 query 关键词，或 mood / tag 筛选条件' }, label: '' };
        }
        for (const key of ['since', 'until']) {
          if (str(args[key]) && !DATE_RE.test(str(args[key]))) {
            return { result: { error: `${key} 需要是 YYYY-MM-DD 格式的日期` }, label: '' };
          }
        }
        const { records, total } = index.search({ ...args, today });
        const scope = monthLabel(records);
        return {
          result: { count: records.length, matched: total, records },
          label: records.length ? `翻看了${scope} ${records.length} 条相关记录` : '没翻到相关的记录',
        };
      }

      case 'read_records': {
        const { records, missing } = index.readRecords({ entryIds: arr(args.entryIds), diaryIds: arr(args.diaryIds) });
        if (records.length === 0) {
          return { result: { error: '没有找到这些 id 对应的记录，请先用 search_memory 获取正确的 id', missing }, label: '没找到这条记录' };
        }
        return { result: { records, missing }, label: `读了 ${records.length} 条记录的原文` };
      }

      case 'list_todos': {
        const status = ['open', 'done', 'all'].includes(args.status) ? args.status : 'open';
        return { result: index.listTodos({ status }), label: '看了一眼待办' };
      }

      case 'propose_todo': {
        const text = str(args.text).slice(0, 120);
        if (!text) return { result: { error: '待办内容不能为空' }, label: '' };
        if (proposals.some((p) => normalize(p.text) === normalize(text))) {
          return { result: { status: 'duplicate', text }, label: '' };
        }
        // Ids must be unique across turns: the browser keys proposal cards by id in a chat history
        // that spans many turns.
        const proposal = { id: `p-${proposals.length + 1}-${suffix()}`, text, reason: str(args.reason).slice(0, 120) };
        proposals.push(proposal);
        return { result: { status: 'proposed', text, note: '已生成待办提案，等待用户确认' }, label: '提议了一个待办', proposal };
      }

      default:
        return { result: { error: `未知工具：${String(call?.name || '').slice(0, 40)}` }, label: '' };
    }
  };
}
