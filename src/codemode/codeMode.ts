// src/codemode/codeMode.ts
//
// Code Mode (https://blog.cloudflare.com/code-mode/): instead of making the
// model call dozens of vault tools one at a time, expose them as a typed
// JavaScript API and give the model one tool that runs code against it in a
// sandbox. Intermediate results stay inside the sandbox; only what the code
// returns or logs goes back to the model.
//
// Every API call goes through the same handler as the classic MCP tool, so
// input validation, READONLY, NOREVEAL and redaction stay identical.

import type { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { runInSandbox, type SandboxLimits } from './sandbox.js';
import {
  type ApiFunctionSpec,
  apiDeclaration,
  functionDeclaration,
} from './schemaToTs.js';

export type CodeModeSetting = 'off' | 'on' | 'only';

export const CODE_MODE_GLOBAL = 'vault';

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

type ToolHandler = (
  input: Record<string, unknown>,
  extra: ToolExtra,
) => CallToolResult | Promise<CallToolResult>;

export interface CodeModeTool {
  /** Method name in the sandbox API, e.g. `search_items`. */
  name: string;
  /** MCP tool name, e.g. `keychain_search_items`. */
  publicName: string;
  title?: string;
  description?: string;
  inputSchema?: z.ZodType;
  outputSchema?: z.ZodType;
  readOnly: boolean;
  destructive: boolean;
  handler: ToolHandler;
}

export function parseCodeModeSetting(raw: string | undefined): CodeModeSetting {
  const value = raw?.trim().toLowerCase();
  if (value === 'only' || value === 'exclusive') return 'only';
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') {
    return 'on';
  }
  return 'off';
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function codeModeLimitsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): SandboxLimits {
  return {
    timeoutMs: positiveInt(env.KEYCHAIN_CODE_MODE_TIMEOUT_MS, 120_000),
    memoryLimitBytes:
      positiveInt(env.KEYCHAIN_CODE_MODE_MEMORY_MB, 64) * 1024 * 1024,
    maxCalls: positiveInt(env.KEYCHAIN_CODE_MODE_MAX_CALLS, 100),
    maxOutputChars: positiveInt(
      env.KEYCHAIN_CODE_MODE_MAX_OUTPUT_CHARS,
      24_000,
    ),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toZodObject(schema: unknown): z.ZodType | undefined {
  if (schema === undefined) return undefined;
  if (schema instanceof z.ZodType) return schema;
  if (isRecord(schema)) return z.object(schema as z.ZodRawShape);
  return undefined;
}

/**
 * Build a Code Mode entry from the arguments of `McpServer.registerTool`.
 * Returns undefined for registrations that do not match the expected shape.
 */
export function codeModeToolFromRegistration(
  publicName: string,
  publicPrefix: string,
  args: unknown[],
): CodeModeTool | undefined {
  const [config, handler] = args;
  if (!isRecord(config) || typeof handler !== 'function') return undefined;
  const name = publicName.startsWith(publicPrefix)
    ? publicName.slice(publicPrefix.length)
    : publicName;
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return undefined;
  const annotations = isRecord(config.annotations) ? config.annotations : {};
  return {
    name,
    publicName,
    title: typeof config.title === 'string' ? config.title : undefined,
    description:
      typeof config.description === 'string' ? config.description : undefined,
    inputSchema: toZodObject(config.inputSchema ?? {}),
    outputSchema: toZodObject(config.outputSchema),
    readOnly: annotations.readOnlyHint !== false,
    destructive: annotations.destructiveHint === true,
    handler: handler as ToolHandler,
  };
}

function jsonSchemaOf(
  schema: z.ZodType | undefined,
  io: 'input' | 'output',
): unknown {
  if (!schema) return undefined;
  try {
    return z.toJSONSchema(schema, { io, unrepresentable: 'any' });
  } catch {
    return undefined;
  }
}

function apiSpec(tool: CodeModeTool): ApiFunctionSpec {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputJsonSchema: jsonSchemaOf(tool.inputSchema, 'input'),
    outputJsonSchema: jsonSchemaOf(tool.outputSchema, 'output'),
    readOnly: tool.readOnly,
    destructive: tool.destructive,
  };
}

function firstSentence(text: string | undefined): string {
  if (!text) return '';
  const match = text.match(/^(.+?[.!?])(\s|$)/s);
  return (match ? match[1] : text).replace(/\s+/g, ' ').trim();
}

function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .map((c) => (c.type === 'text' ? c.text : `[${c.type} content]`))
    .join('\n');
}

/** Return value of a vault API call inside the sandbox. */
export function apiValueFromResult(result: CallToolResult): unknown {
  if (result.isError) {
    const sc = result.structuredContent;
    const policy =
      isRecord(sc) && typeof sc.error === 'string' ? ` (${sc.error})` : '';
    throw new Error(`${textOf(result) || 'Tool call failed'}${policy}`);
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  return { text: textOf(result) };
}

export interface RegisterCodeModeOptions {
  tools: CodeModeTool[];
  /** Registers a tool without the READONLY filter of registerTools. */
  register: (name: string, ...args: unknown[]) => unknown;
  publicPrefix: string;
  isReadOnly: boolean;
  isNoReveal: boolean;
  limits: SandboxLimits;
}

function executeDescription(opts: RegisterCodeModeOptions): string {
  const g = CODE_MODE_GLOBAL;
  const index = opts.tools
    .map((t) => {
      const flag = t.destructive
        ? ' [destructive]'
        : t.readOnly
          ? ''
          : ' [write]';
      return `- ${g}.${t.name}()${flag}: ${firstSentence(t.description) || t.title || ''}`;
    })
    .join('\n');
  const policy: string[] = [];
  if (opts.isReadOnly)
    policy.push('READONLY is on: only read functions exist.');
  if (opts.isNoReveal) {
    policy.push(
      'NOREVEAL is on: secrets stay redacted even with reveal: true.',
    );
  }
  return [
    `Run JavaScript against the vault API in an isolated sandbox. Use this to chain several vault operations in one call: search, filter, look up and update items with loops and conditions, and return only the final answer. Intermediate results stay in the sandbox and do not use context.`,
    '',
    `Write an async arrow function, for example: async () => { const { results } = await ${g}.search_items({ text: 'github' }); return results.map((i) => i.name); }`,
    '',
    'Rules:',
    `- Call ${opts.publicPrefix}api first to read the TypeScript input and output types of the functions you will use.`,
    `- Each function takes one input object (the same arguments as the MCP tool of the same name) and returns a Promise of its structured result.`,
    `- Descriptions that name an MCP tool such as ${opts.publicPrefix}get_item mean the method ${CODE_MODE_GLOBAL}.get_item.`,
    '- A failed call throws an Error with name "ToolError"; use try/catch to continue.',
    '- Return a JSON-serializable value. console.log() output is also returned.',
    '- No network, filesystem, timers, require or import exist in the sandbox.',
    `- Limits per run: ${opts.limits.timeoutMs} ms, ${opts.limits.maxCalls} function calls, ${opts.limits.maxOutputChars} characters of output.`,
    '- Secrets stay redacted unless you pass reveal: true. Compare or check secrets inside the code and return only the conclusion, not the secret values.',
    ...policy.map((p) => `- ${p}`),
    '',
    `Functions on the global "${g}":`,
    index,
  ].join('\n');
}

export function registerCodeModeTools(opts: RegisterCodeModeOptions): void {
  const byName = new Map(opts.tools.map((t) => [t.name, t]));
  let specs: Map<string, ApiFunctionSpec> | undefined;
  const getSpecs = () => {
    specs ??= new Map(opts.tools.map((t) => [t.name, apiSpec(t)]));
    return specs;
  };

  opts.register(
    `${opts.publicPrefix}api`,
    {
      title: 'Code Mode API',
      description: `Return the TypeScript declarations of the vault API used by ${opts.publicPrefix}execute. Pass function names to get only those, or a search term to match names and descriptions. With no arguments, return every function.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: {
        functions: z
          .array(z.string())
          .optional()
          .describe(
            'Function names to describe, e.g. ["search_items", "get_item"].',
          ),
        search: z
          .string()
          .optional()
          .describe(
            'Case-insensitive term matched against function names, titles and descriptions.',
          ),
      },
      outputSchema: {
        declarations: z.string(),
        functions: z.array(z.string()),
        unknown: z.array(z.string()),
      },
    },
    async (input: { functions?: string[]; search?: string }) => {
      const all = getSpecs();
      const requested = input.functions ?? [];
      const unknown = requested.filter((n) => !all.has(n));
      const term = input.search?.trim().toLowerCase();
      let selected = [...all.values()];
      if (requested.length > 0) {
        selected = selected.filter((s) => requested.includes(s.name));
      }
      if (term) {
        selected = selected.filter((s) =>
          [s.name, s.title, s.description]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)),
        );
      }
      const declarations =
        selected.length === all.size
          ? apiDeclaration(CODE_MODE_GLOBAL, selected)
          : selected.map((s) => functionDeclaration(s, 0)).join('\n\n');
      const structuredContent = {
        declarations,
        functions: selected.map((s) => s.name),
        unknown,
      };
      const header =
        unknown.length > 0
          ? `// Unknown functions: ${unknown.join(', ')}\n`
          : '';
      return {
        structuredContent,
        content: [
          {
            type: 'text' as const,
            text:
              selected.length > 0
                ? `${header}${declarations}`
                : `${header}// No function matched.`,
          },
        ],
      };
    },
  );

  opts.register(
    `${opts.publicPrefix}execute`,
    {
      title: 'Code Mode Execute',
      description: executeDescription(opts),
      annotations: {
        readOnlyHint: opts.isReadOnly,
        destructiveHint: !opts.isReadOnly,
        idempotentHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        code: z
          .string()
          .min(1)
          .max(100_000)
          .describe(
            `JavaScript async arrow function that uses the "${CODE_MODE_GLOBAL}" API and returns the result.`,
          ),
      },
    },
    async (input: { code: string }, extra: ToolExtra) => {
      const functions: Record<string, (args: unknown) => Promise<unknown>> = {};
      for (const [name, tool] of byName) {
        functions[name] = async (args: unknown) => {
          const schema = tool.inputSchema ?? z.object({});
          const parsed = schema.safeParse(args ?? {});
          if (!parsed.success) {
            throw new Error(
              `Invalid input for ${CODE_MODE_GLOBAL}.${name}: ${z.prettifyError(parsed.error)}`,
            );
          }
          const result = await tool.handler(
            parsed.data as Record<string, unknown>,
            extra,
          );
          return apiValueFromResult(result);
        };
      }

      const run = await runInSandbox({
        code: input.code,
        globalName: CODE_MODE_GLOBAL,
        functions,
        limits: opts.limits,
        signal: extra.signal,
      });

      const structuredContent: Record<string, unknown> = {
        ok: run.ok,
        result: run.result,
        logs: run.logs,
        calls: run.calls.map((c) => ({ tool: c.name, ok: c.ok, ms: c.ms })),
        durationMs: run.durationMs,
      };
      if (run.error) structuredContent.error = run.error;
      if (run.resultTruncated) structuredContent.resultTruncated = true;
      if (run.logsTruncated) structuredContent.logsTruncated = true;

      const parts: string[] = [];
      if (run.logs.length > 0) {
        parts.push(`Logs:\n${run.logs.join('\n')}`);
        if (run.logsTruncated) parts.push('[logs truncated]');
      }
      if (run.ok) {
        const shown =
          typeof run.result === 'string' && run.resultTruncated
            ? run.result
            : JSON.stringify(run.result, null, 2);
        parts.push(`Result:\n${shown}`);
        if (run.resultTruncated) {
          parts.push(
            `[result truncated at ${opts.limits.maxOutputChars} characters: return less data]`,
          );
        }
      } else {
        parts.push(`Error: ${run.error ?? 'unknown error'}`);
      }
      parts.push(`(${run.calls.length} call(s), ${run.durationMs} ms)`);

      return {
        structuredContent,
        content: [{ type: 'text' as const, text: parts.join('\n\n') }],
        ...(run.ok ? {} : { isError: true }),
      };
    },
  );
}
