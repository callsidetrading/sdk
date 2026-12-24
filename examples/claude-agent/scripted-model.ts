/**
 * A loopback stand-in for Anthropic's Messages API, so a full Agent SDK session runs with no key and no network.
 * It answers each request with the next scripted step, and keeps the tool results the agent sent back.
 */
export interface Step {
  calls?: { name: string; input: Record<string, unknown> }[];
  text?: string;
}

interface Block {
  type: string;
  name?: string;
  tool_use_id?: string;
  content?: string | { type: string; text?: string }[];
  is_error?: boolean;
}
interface Request {
  stream?: boolean;
  tools?: { name?: string; description?: string }[];
  messages: { role: string; content: string | Block[] }[];
}

export interface ToolResult {
  id: string;
  text: string;
  isError: boolean;
}

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

type Reply =
  { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

function reply(id: string, step: Step, stream: boolean) {
  const blocks: Reply[] = [
    ...(step.text ? [{ type: 'text' as const, text: step.text }] : []),
    ...(step.calls ?? []).map((call, i) => ({
      type: 'tool_use' as const,
      id: `toolu_${id}_${i}`,
      name: call.name,
      input: call.input,
    })),
  ];
  const stopReason = step.calls?.length ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 1, output_tokens: 1 };
  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'scripted', usage };
  if (!stream) return Response.json({ ...message, content: blocks, stop_reason: stopReason, stop_sequence: null });

  const parts = [
    event('message_start', { message: { ...message, content: [], stop_reason: null, stop_sequence: null } }),
  ];
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      parts.push(event('content_block_start', { index, content_block: { type: 'text', text: '' } }));
      parts.push(event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } }));
    } else {
      const { input, ...start } = block;
      parts.push(event('content_block_start', { index, content_block: { ...start, input: {} } }));
      const partial_json = JSON.stringify(input);
      parts.push(event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json } }));
    }
    parts.push(event('content_block_stop', { index }));
  });
  parts.push(event('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage }));
  parts.push(event('message_stop', {}));
  return new Response(parts.join(''), { headers: { 'content-type': 'text/event-stream' } });
}

/** `marker` is a tool name prefix: requests without such a tool, such as a title request, get a short text reply. */
export function serveModel(steps: Step[], { port = 0, marker = 'mcp__callside__' } = {}) {
  const results = new Map<string, ToolResult>();
  const offered = new Map<string, string>();
  const unexpected: string[] = [];
  let served = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') return Response.json({ input_tokens: 1 });
      if (req.method !== 'POST' || pathname !== '/v1/messages') {
        unexpected.push(`${req.method} ${pathname}`);
        return new Response(null, { status: 404 });
      }
      const body = (await req.json()) as Request;
      const ours = body.tools?.some((t) => t.name?.startsWith(marker));
      if (!ours) return reply(`side_${++served}`, { text: 'OK' }, !!body.stream);
      for (const tool of body.tools ?? []) if (tool.name) offered.set(tool.name, tool.description ?? '');
      for (const message of body.messages) {
        if (typeof message.content === 'string') continue;
        for (const block of message.content) {
          if (block.type !== 'tool_result' || !block.tool_use_id) continue;
          const text =
            typeof block.content === 'string'
              ? block.content
              : (block.content ?? []).map((part) => part.text ?? '').join('');
          results.set(block.tool_use_id, { id: block.tool_use_id, text, isError: !!block.is_error });
        }
      }
      const step = body.messages.filter((m) => m.role === 'assistant').length;
      return reply(`step${step}`, steps[step] ?? { text: 'Done.' }, !!body.stream);
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    /** Tool results in the order the scripted calls were made. */
    results: () => [...results.values()].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })),
    /** Every tool the agent offered the model, by name, with its description. */
    offered: () => Object.fromEntries([...offered].sort(([a], [b]) => a.localeCompare(b))),
    unexpected,
    stop: () => server.stop(true),
  };
}
