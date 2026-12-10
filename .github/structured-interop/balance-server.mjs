// An SDK stdio server. Only the MCP transport writes to stdout.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const require = createRequire(resolve('package.json'));
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const balance = { account: 'demo-731', available: { cents: 1425, currency: 'USD' }, overdue: false };
const text = [{ type: 'text', text: 'Account checked' }];
const balanceSchema = {
  type: 'object',
  required: ['account', 'available', 'overdue'],
  properties: {
    account: { type: 'string' },
    available: {
      type: 'object', required: ['cents', 'currency'],
      properties: { cents: { type: 'integer' }, currency: { type: 'string' } },
    },
    overdue: { type: 'boolean' },
  },
};
const tools = [
  ['get_balance', balanceSchema, { content: [], structuredContent: balance }],
  ['empty_object', { type: 'object' }, { content: [], structuredContent: {} }],
  ['balance_with_text', balanceSchema, { content: text, structuredContent: balance }],
  ['text_only', undefined, { content: text }],
  ['empty_result', undefined, { content: [] }],
];
const server = new Server({ name: 'balance-stdio', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map(([name, outputSchema]) => ({
    name, description: name, inputSchema: { type: 'object', properties: {} },
    ...(outputSchema ? { outputSchema } : {}),
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const tool = tools.find(([name]) => name === params.name);
  if (!tool) throw new Error('Unknown tool: ' + params.name);
  return tool[2];
});
await server.connect(new StdioServerTransport());
