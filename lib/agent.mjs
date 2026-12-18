// Tool-calling agent loop: model -> tool calls -> results -> model ... until the model answers.
//
// Controls that keep the loop safe and predictable:
//   - at most `maxSteps` model calls; the last one is forced to answer (tools are withheld)
//   - at most `maxToolCallsPerStep` tool executions per model call
//   - a model that rejects the tools parameter degrades to a single no-tools call
//   - a stream that breaks after emitting text is retried once without streaming
//   - JSON answers that fail to parse get one repair turn
//   - an AbortSignal stops the loop between steps and cancels the in-flight model call
//
// Every model call and tool call is recorded as a Langfuse span under `trace`.

import { chatCompletion } from './llm.mjs';

const JSON_REPAIR_MESSAGE = '上面的输出不是合法的 JSON 对象。请只返回一个合法的 JSON 对象，不要加任何说明或代码块标记。';

function addUsage(total, usage = {}) {
  total.input += usage.input || 0;
  total.output += usage.output || 0;
  total.total += usage.total || (usage.input || 0) + (usage.output || 0);
  if (usage.reasoning) total.reasoning = (total.reasoning || 0) + usage.reasoning;
}

// HTTP errors that usually mean "this endpoint does not accept the tools parameter".
function isToolsRejection(err) {
  return [400, 404, 422].includes(err?.status) && /tool|function|unsupported|not supported|invalid/i.test(String(err?.message || ''));
}

function tryParseJson(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} cfg       model config (getAiConfig)
 * @param {object} opts
 *   trace, systemPrompt, messages
 *   tools             OpenAI function schemas; null disables tool calling
 *   execute(call)     -> { result, label, proposal? }
 *   expectJson        final answer must be a JSON object (enables the repair turn)
 *   stream / onEvent  'token' deltas are forwarded as { type: 'token', text }
 *   signal            AbortSignal
 *   prompt            { name, version } to stamp on every generation span
 * @returns { text, finishReason, steps, toolCalls, proposals, usage, degraded }
 */
export async function runAgent(cfg, opts = {}) {
  const {
    trace,
    systemPrompt,
    messages = [],
    tools = null,
    execute = null,
    maxSteps = 6,
    maxToolCallsPerStep = 3,
    expectJson = false,
    stream = false,
    onEvent = () => {},
    signal = null,
    prompt = null,
    spanPrefix = 'llm.step',
  } = opts;

  const state = {
    text: '',
    preamble: '',
    finishReason: 'stop',
    steps: 0,
    toolCalls: [],
    proposals: [],
    usage: { input: 0, output: 0, total: 0 },
    degraded: false,
  };

  // Without tools the model answers in one call — unless JSON mode needs room for a repair turn.
  let usableTools = Array.isArray(tools) && tools.length > 0 ? tools : null;
  let history = messages.map((m) => ({ ...m }));
  let totalSteps = usableTools || expectJson ? maxSteps : 1;
  let streamMode = stream;
  let step = 0;

  while (step < totalSteps) {
    if (signal?.aborted) {
      state.finishReason = 'aborted';
      break;
    }
    const isLast = step === totalSteps - 1;

    let res;
    try {
      res = await chatCompletion(cfg, {
        systemPrompt,
        messages: history,
        // JSON mode whenever this call may produce the final answer: always without tools,
        // otherwise only on the forced last step (some endpoints reject JSON mode plus tools).
        expectJson: expectJson && (isLast || !usableTools),
        tools: isLast ? null : usableTools,
        stream: streamMode,
        onDelta: (text) => onEvent({ type: 'token', text }),
        signal,
        trace,
        spanName: `${spanPrefix}.${step + 1}`,
        prompt,
        metadata: { step: step + 1, totalSteps, degraded: state.degraded },
      });
    } catch (err) {
      if (signal?.aborted) {
        state.finishReason = 'aborted';
        break;
      }
      // The endpoint refuses the tools parameter: restart this turn as a plain single-shot call.
      if (usableTools && state.steps === 0 && isToolsRejection(err)) {
        usableTools = null;
        state.degraded = true;
        history = messages.map((m) => ({ ...m }));
        totalSteps = expectJson ? maxSteps : 1;
        step = 0;
        continue;
      }
      // The stream broke after text was already shown: clear it and redo this step unstreamed.
      if (err.partial && streamMode) {
        streamMode = false;
        onEvent({ type: 'reset' });
        continue;
      }
      throw err;
    }

    state.steps += 1;
    addUsage(state.usage, res.usage);

    if (res.toolCalls.length > 0 && !isLast) {
      const calls = res.toolCalls.slice(0, maxToolCallsPerStep);
      // `reasoning` goes back with the tool call: thinking models refuse the next step without it.
      history.push({ role: 'assistant', content: res.text || '', toolCalls: calls, reasoning: res.reasoning });
      if (res.text) state.preamble += res.text;

      for (const call of calls) {
        if (signal?.aborted) break;
        const toolSpan = trace.startSpan(`tool.${call.name}`, { type: 'tool', input: call.args });
        let out;
        try {
          out = execute ? await execute(call) : { result: { error: '工具执行器不可用' }, label: '' };
        } catch (err) {
          toolSpan.recordError(err);
          out = { result: { error: `工具执行出错：${String(err?.message || err).slice(0, 200)}` }, label: '工具出了点问题' };
        }
        toolSpan.setOutput(out.result).end();
        state.toolCalls.push({ name: call.name, args: call.args });
        if (out.label) onEvent({ type: 'step', tool: call.name, label: out.label });
        if (out.proposal) {
          state.proposals.push(out.proposal);
          onEvent({ type: 'proposal', ...out.proposal });
        }
        history.push({ role: 'tool', toolCallId: call.id, name: call.name, content: JSON.stringify(out.result) });
      }
      step += 1;
      continue;
    }

    // Final answer. For JSON agents, one repair turn if the model wrapped or broke the object.
    if (expectJson && !tryParseJson(res.text) && !isLast && !state.repaired) {
      state.repaired = true;
      history.push({ role: 'assistant', content: res.text }, { role: 'user', content: JSON_REPAIR_MESSAGE });
      onEvent({ type: 'reset' });
      step += 1;
      continue;
    }

    state.text = state.preamble + res.text;
    break;
  }

  if (!state.text && state.finishReason !== 'aborted') state.finishReason = 'max_steps';
  return state;
}

export { tryParseJson };
