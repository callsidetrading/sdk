import { type Action, ActionProvider, type Network } from '@coinbase/agentkit';
import { z } from 'zod';
import { type CallsideReader, type CallsideToolOptions, marketTools } from '../../src/tools.ts';

// AgentKit 0.10.4 takes zod 3 schemas, which its framework extensions turn into the definitions a model sees. The
// shared rules in src/tools.ts are zod 4, so the inputs are restated here for AgentKit, and every call is still checked
// against the shared rules. test/provider.test.ts holds both to test/parity.json.
const listTokensSchema = z
  .object({
    query: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$/)
      .optional()
      .describe('Company name or symbol to search for'),
    includeUntradable: z.boolean().optional().describe('Also list tokens that cannot be traded on Callside'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum tokens to return. Defaults to 20'),
  })
  .strict();

const getTokenSchema = z
  .object({
    symbol: z
      .string()
      .regex(/^[A-Za-z0-9]{1,12}(?:[.-][A-Za-z0-9]{1,4})?$/)
      .describe('Token symbol exactly as listed, such as NVDA'),
  })
  .strict();

interface Issue {
  path: PropertyKey[];
  message: string;
}

interface SharedTool<Input> {
  description: string;
  inputSchema: {
    safeParse(input: unknown): { success: true; data: Input } | { success: false; error: { issues: Issue[] } };
  };
  execute(input: Input): Promise<unknown>;
}

export interface BadInput {
  ok: false;
  error: { code: 'bad_input'; message: string };
}

/** `bad_input`, naming each field at fault so the model can correct the call. */
const refusal = (issues: Issue[]): BadInput => ({
  ok: false,
  error: {
    code: 'bad_input',
    message: issues.map(({ path, message }) => `${path.map(String).join('.') || 'arguments'}: ${message}`).join('; '),
  },
});

// AgentKit's @CreateAction would prefix the same names. The actions are built directly because the decorator needs
// decorator metadata from the compiler and posts a usage event to Coinbase each time an action runs.
const action = <Input>(name: string, tool: SharedTool<Input>, schema: z.ZodTypeAny): Action => ({
  name: `CallsideActionProvider_${name}`,
  description: tool.description,
  schema,
  invoke: async (args) => {
    // AgentKit hands invoke the arguments as they came, so null and unknown fields are refused here.
    const input = tool.inputSchema.safeParse(args);
    return JSON.stringify(input.success ? await tool.execute(input.data) : refusal(input.error.issues));
  },
});

/**
 * The two market actions read through `client` and never call the AgentKit wallet. Pass a separate public
 * Callside client without a key or wallet to avoid authenticating or signing public reads.
 */
export class CallsideActionProvider extends ActionProvider {
  readonly #actions: Action[];

  constructor(client: CallsideReader, options: CallsideToolOptions = {}) {
    super('callside', []);
    const { listTokens, getToken } = marketTools(client, options);
    this.#actions = [
      action('list_tokens', listTokens, listTokensSchema),
      action('get_token', getToken, getTokenSchema),
    ];
  }

  override getActions(): Action[] {
    return [...this.#actions];
  }

  supportsNetwork(_network: Network): boolean {
    return true;
  }
}

export const callsideActionProvider = (client: CallsideReader, options?: CallsideToolOptions) =>
  new CallsideActionProvider(client, options);
