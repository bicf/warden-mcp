import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { z } from 'zod';

import {
  apiDeclaration,
  functionDeclaration,
  schemaToTs,
} from './schemaToTs.js';

describe('schemaToTs', () => {
  test('converts primitives, enums, literals, unions and arrays', () => {
    assert.equal(schemaToTs({ type: 'string' }), 'string');
    assert.equal(schemaToTs({ type: 'integer' }), 'number');
    assert.equal(schemaToTs({ type: ['string', 'null'] }), 'string | null');
    assert.equal(schemaToTs({ enum: ['a', 'b'] }), '"a" | "b"');
    assert.equal(schemaToTs({ const: 3 }), '3');
    assert.equal(
      schemaToTs({
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      }),
      'Array<string | number>',
    );
    assert.equal(
      schemaToTs({ type: 'array', items: { type: 'string' } }),
      'string[]',
    );
    assert.equal(schemaToTs({}), 'unknown');
    assert.equal(
      schemaToTs({ type: 'object', additionalProperties: { type: 'number' } }),
      'Record<string, number>',
    );
  });

  test('converts zod objects with docs, optional keys and constraints', () => {
    const schema = z.toJSONSchema(
      z.object({
        id: z.string().describe('Item id.'),
        'odd-key': z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional().describe('Rows.'),
      }),
      { io: 'input' },
    );
    const ts = schemaToTs(schema);
    assert.match(ts, /\/\*\* Item id\. \*\/\n {2}id: string;/);
    assert.match(ts, /"odd-key"\?: boolean;/);
    assert.match(ts, /Constraints: min 1, max 500\./);
    assert.match(ts, /limit\?: number;/);
  });

  test('escapes comment terminators in descriptions', () => {
    const ts = schemaToTs({
      type: 'object',
      properties: { a: { type: 'string', description: 'bad */ text' } },
    });
    assert.ok(!ts.includes('bad */'));
  });

  test('builds function declarations and the API block', () => {
    const input = z.toJSONSchema(z.object({ term: z.string() }), {
      io: 'input',
    });
    const output = z.toJSONSchema(z.object({ version: z.string() }), {
      io: 'output',
    });
    const fn = functionDeclaration(
      {
        name: 'get_password',
        title: 'Get Password',
        description: 'Get a password.',
        inputJsonSchema: input,
        outputJsonSchema: output,
        readOnly: true,
        destructive: false,
      },
      0,
    );
    assert.match(
      fn,
      /get_password\(input: \{\n {2}term: string;\n\}\): Promise<\{\n {2}version: string;\n\}>;/,
    );

    const optionalInput = functionDeclaration(
      {
        name: 'list_folders',
        inputJsonSchema: z.toJSONSchema(
          z.object({ search: z.string().optional() }),
        ),
        readOnly: true,
        destructive: false,
      },
      0,
    );
    assert.match(optionalInput, /list_folders\(input\?: /);

    const noInput = functionDeclaration(
      {
        name: 'delete_all',
        inputJsonSchema: z.toJSONSchema(z.object({})),
        readOnly: false,
        destructive: true,
      },
      0,
    );
    assert.match(noInput, /Destructive: deletes or overwrites data\./);
    assert.match(noInput, /delete_all\(\): Promise<any>;/);

    const block = apiDeclaration('vault', [
      { name: 'status', readOnly: true, destructive: false },
    ]);
    assert.equal(
      block,
      'declare const vault: {\n  status(): Promise<any>;\n};',
    );
  });
});
