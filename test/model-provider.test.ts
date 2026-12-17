/**
 * `modelProvider` on a generation: who served the model, sent as `gen_ai.provider.name`,
 * which the backend shows and prices by.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Trace } from '../src/trace.js';
import { ROUTING, setup, spanByName } from './support/in-memory-tracer.js';

const PROVIDER = 'gen_ai.provider.name';

/** The attributes of the one generation `run` records. */
function attributesOf(run: (trace: Trace) => void) {
  const { exporter, tracer } = setup();
  run(new Trace(tracer, ROUTING));
  return spanByName(exporter, 'answer').attributes;
}

describe('modelProvider', () => {
  it('is sent when given at the start', () => {
    const attrs = attributesOf((trace) =>
      trace.generation('answer', { model: 'claude-opus-5', modelProvider: 'anthropic' }).end()
    );
    assert.equal(attrs[PROVIDER], 'anthropic');
    assert.equal(attrs['gen_ai.request.model'], 'claude-opus-5');
  });

  it('is sent when given to update()', () => {
    const attrs = attributesOf((trace) =>
      trace.generation('answer').update({ modelProvider: 'aws.bedrock' }).end()
    );
    assert.equal(attrs[PROVIDER], 'aws.bedrock');
  });

  it('is sent when given to end(), and replaces an earlier one', () => {
    const attrs = attributesOf((trace) =>
      trace
        .generation('answer', { modelProvider: 'openai' })
        .end({ model: 'gpt-5', modelProvider: 'azure.ai.openai' })
    );
    assert.equal(attrs[PROVIDER], 'azure.ai.openai');
  });

  it('survives an update() and an end() that do not name it', () => {
    const attrs = attributesOf((trace) =>
      trace
        .generation('answer', { modelProvider: 'anthropic' })
        .update({ model: 'claude-opus-5' })
        .end({ usage: { input_tokens: 1 } })
    );
    assert.equal(attrs[PROVIDER], 'anthropic');
  });

  it('is absent when not given, or given empty', () => {
    const without = attributesOf((trace) =>
      trace.generation('answer', { model: 'claude-opus-5' }).update({}).end({ model: 'gpt-5' })
    );
    assert.ok(!(PROVIDER in without));

    const empty = attributesOf((trace) =>
      trace.generation('answer', { modelProvider: '' }).end({ modelProvider: '' })
    );
    assert.ok(!(PROVIDER in empty));
  });
});
