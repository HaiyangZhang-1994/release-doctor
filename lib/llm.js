import Anthropic from '@anthropic-ai/sdk';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_FILE = 50_000;
const MAX_EXPLANATION = 4_000;

/** Validates the model's patch answer. Throws with a message the model can learn from. */
export function parsePatch(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('model output is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('model output must be a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (key !== 'explanation' && key !== 'fileContent') throw new Error(`unexpected field: ${key}`);
  }
  if (typeof value.explanation !== 'string' || value.explanation.length > MAX_EXPLANATION) {
    throw new Error('explanation must be a string');
  }
  if (typeof value.fileContent !== 'string' || value.fileContent.length > MAX_FILE) {
    throw new Error('fileContent must be a string with the whole pricing.js');
  }
  return { explanation: value.explanation, fileContent: value.fileContent };
}

const QUOTE_KEYS = ['subtotal', 'discount', 'shipping', 'total'];

function parseObject(raw, allowed) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('model output is not valid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('model output must be a JSON object');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`unexpected field: ${key}`);
  }
  return value;
}

const shortText = (v, max = MAX_EXPLANATION) => typeof v === 'string' && v.length > 0 && v.length <= max;

/**
 * Validates the model's proposed correct answer for a reported quote. It is a suggestion: a human
 * confirms or edits it before anything is verified against it.
 */
export function parseExpectation(raw) {
  const value = parseObject(raw, ['reasoning', 'outcome', 'expect', 'expectError']);
  if (!shortText(value.reasoning)) throw new Error('reasoning must be a string');
  if (value.outcome === 'error') {
    if (typeof value.expectError !== 'string' || !/^[A-Z][A-Za-z]{0,40}Error$/.test(value.expectError)) {
      throw new Error('expectError must be an error name such as RangeError');
    }
    return { reasoning: value.reasoning, expectError: value.expectError };
  }
  if (value.outcome !== 'quote') throw new Error('outcome must be quote or error');
  const expect = value.expect;
  const keys = expect && typeof expect === 'object' ? Object.keys(expect) : [];
  const exact = keys.length === QUOTE_KEYS.length && QUOTE_KEYS.every((k) => keys.includes(k));
  if (!exact || !QUOTE_KEYS.every((k) => Number.isInteger(expect[k]) && expect[k] >= 0)) {
    throw new Error(`expect must have exactly ${QUOTE_KEYS.join(', ')} as non-negative integer cents`);
  }
  return { reasoning: value.reasoning, expect: Object.fromEntries(QUOTE_KEYS.map((k) => [k, expect[k]])) };
}

/** Validates the model's recommendation on adding a test case. */
export function parseReview(raw) {
  const value = parseObject(raw, ['recommendation', 'reason']);
  if (value.recommendation !== 'add' && value.recommendation !== 'skip') {
    throw new Error('recommendation must be add or skip');
  }
  if (!shortText(value.reason)) throw new Error('reason must be a string');
  return { recommendation: value.recommendation, reason: value.reason };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Replays recorded answers from fixtures/llm, so the demo and the tests run without an API key.
 * The diagnosis is streamed in small chunks to behave like the live client. The answers were
 * recorded for the demo: v2 failing its tests, and the WELCOME5 cart reported as wrong.
 */
export function createReplayLlm({ fixturesDir, delayMs = 30 }) {
  const fixture = (name) => readFile(join(fixturesDir, name), 'utf8');
  return {
    mode: 'replay',
    async diagnose({ kind = 'test', onText }) {
      const text = await fixture(`diagnosis-${kind}.md`);
      const chunks = text.match(/[\s\S]{1,40}/g) ?? [];
      for (const chunk of chunks) {
        if (delayMs) await sleep(delayMs);
        onText(chunk);
      }
      return text;
    },
    async propose({ attempt }) {
      const dir = join(fixturesDir, `attempt-${attempt}`);
      let fileContent;
      let explanation;
      try {
        fileContent = await readFile(join(dir, 'pricing.js'), 'utf8');
        explanation = (await readFile(join(dir, 'explanation.md'), 'utf8')).trim();
      } catch {
        throw new Error(`no recorded patch for attempt ${attempt}`);
      }
      if (delayMs) await sleep(delayMs * 10);
      return { explanation, fileContent };
    },
    async expectation() {
      if (delayMs) await sleep(delayMs * 10);
      return parseExpectation(await fixture('expectation.json'));
    },
    async reviewCase() {
      if (delayMs) await sleep(delayMs * 10);
      return parseReview(await fixture('review.json'));
    },
  };
}

const SYSTEM = `You repair a broken release of pricing.js, the checkout pricing module of an online shop.
A release failed its scenario tests. You see the module's source, the scenario specification and the
failing scenarios with their expected and actual results.

Rules:
- You may change only pricing.js. The scenarios define correct behavior; never argue with them.
- Keep the module's intended new features; fix the regression, do not revert to an old version.
- pricing.js must stay a self-contained ES module that exports quote(items, couponCode).
  No imports, no globals such as process or globalThis, no network, no timers, no eval.
- Keep the change minimal and the existing style.`;

function describeContext({ source, failures, spec }) {
  return [
    `Specification: ${spec}`,
    `Current pricing.js:\n\`\`\`js\n${source}\n\`\`\``,
    `Failing scenarios:\n${JSON.stringify(failures, null, 2)}`,
  ].join('\n\n');
}

function describePrevious(previous) {
  if (!previous.length) return '';
  const parts = previous.map((p, i) => {
    if (p.invalidOutput) return `Attempt ${i + 1} produced invalid output: ${p.invalidOutput}`;
    if (p.violations) return `Attempt ${i + 1} was rejected by the scope check: ${p.violations.join('; ')}`;
    return `Attempt ${i + 1}:\n\`\`\`js\n${p.fileContent}\n\`\`\`\nStill failing:\n${JSON.stringify(p.failures, null, 2)}`;
  });
  return `\n\nYour previous attempts did not pass:\n\n${parts.join('\n\n')}`;
}

const PATCH_SCHEMA = {
  type: 'object',
  properties: {
    explanation: { type: 'string', description: 'One short paragraph: what was wrong and what you changed.' },
    fileContent: { type: 'string', description: 'The complete new content of pricing.js.' },
  },
  required: ['explanation', 'fileContent'],
  additionalProperties: false,
};

const QUOTE_SCHEMA = {
  type: 'object',
  properties: Object.fromEntries(QUOTE_KEYS.map((k) => [k, { type: 'integer' }])),
  required: QUOTE_KEYS,
  additionalProperties: false,
};

const EXPECTATION_SCHEMA = {
  type: 'object',
  properties: {
    reasoning: { type: 'string', description: 'Two or three sentences: how the specification gives this answer.' },
    outcome: { type: 'string', enum: ['quote', 'error'], description: 'quote, or error if the order must be refused.' },
    expect: { ...QUOTE_SCHEMA, description: 'The correct quote in integer cents (all zero when outcome is error).' },
    expectError: { type: 'string', description: 'The error name when outcome is error, such as RangeError; empty otherwise.' },
  },
  required: ['reasoning', 'outcome', 'expect', 'expectError'],
  additionalProperties: false,
};

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    recommendation: { type: 'string', enum: ['add', 'skip'] },
    reason: { type: 'string', description: 'One short paragraph for the engineer who decides.' },
  },
  required: ['recommendation', 'reason'],
  additionalProperties: false,
};

const REVIEW_SYSTEM = `You review regression test cases for pricing.js, the checkout pricing module of an online shop.
A candidate case comes from an incident that the existing test cases did not catch. Decide whether adding it
to the test set adds coverage. Name the rule or code path it exercises and whether an existing case already
covers the same one. Facts computed by the system (duplicates, whether the case catches the bug) are given;
do not contradict them. A human makes the final decision.`;

function assertNotRefused(message) {
  if (message.stop_reason === 'refusal') throw new Error('the model declined the request');
  if (message.stop_reason === 'max_tokens') throw new Error('the model answer was cut off');
}

/**
 * Calls the Anthropic API. The diagnosis streams; the patch uses structured output (a JSON schema),
 * and is validated again with parsePatch because the model is an untrusted input.
 */
export function createLiveLlm({ apiKey, model = 'claude-opus-5-5', spec, timeoutMs = 120_000 }) {
  const client = new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 2 });
  // Fall back to another model if this one declines; the API picks it by refusal category.
  const common = { model, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default', system: SYSTEM };

  const textOf = (message) =>
    message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');

  async function structured({ system = SYSTEM, schema, content }) {
    const message = await client.beta.messages.create({
      ...common,
      system,
      max_tokens: 16000,
      output_config: { effort: 'medium', format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content }],
    });
    assertNotRefused(message);
    return textOf(message);
  }

  const ASK = {
    test: 'Explain the root cause of each failure for the on-call engineer in a few short paragraphs. Do not write the fix yet.',
    report:
      'A customer reported the quote above as wrong; the correct answer is not known yet. Using the specification, explain what is wrong and the root cause in the code, for the on-call engineer, in a few short paragraphs. Mention other defects you notice in the code. Do not write the fix yet.',
  };

  return {
    mode: 'live',
    async diagnose({ kind = 'test', source, failures, onText }) {
      const stream = client.beta.messages.stream({
        ...common,
        max_tokens: 8000,
        output_config: { effort: 'medium' },
        messages: [
          {
            role: 'user',
            content: `${describeContext({ source, failures, spec })}\n\n${ASK[kind]}`,
          },
        ],
      });
      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          onText(event.delta.text);
        }
      }
      const message = await stream.finalMessage();
      assertNotRefused(message);
      return message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
    },
    async propose({ source, failures, diagnosis, previous }) {
      const message = await client.beta.messages.create({
        ...common,
        max_tokens: 16000,
        output_config: { effort: 'medium', format: { type: 'json_schema', schema: PATCH_SCHEMA } },
        messages: [
          {
            role: 'user',
            content: `${describeContext({ source, failures, spec })}\n\nDiagnosis:\n${diagnosis}${describePrevious(previous)}\n\nReturn the fixed pricing.js.`,
          },
        ],
      });
      assertNotRefused(message);
      return parsePatch(textOf(message));
    },
    async expectation({ source, report, diagnosis }) {
      const text = await structured({
        schema: EXPECTATION_SCHEMA,
        content: `Specification: ${spec}\n\nCurrent pricing.js:\n\`\`\`js\n${source}\n\`\`\`\n\nReported quote (input and what the live release answered):\n${JSON.stringify(report, null, 2)}\n\nDiagnosis:\n${diagnosis}\n\nWhat should quote() return for this input according to the specification? Work it out from the specification, not from the code.`,
      });
      return parseExpectation(text);
    },
    async reviewCase({ candidate, existing, checks }) {
      const text = await structured({
        system: REVIEW_SYSTEM,
        schema: REVIEW_SCHEMA,
        content: `Specification: ${spec}\n\nCandidate case:\n${JSON.stringify(candidate, null, 2)}\n\nExisting cases:\n${JSON.stringify(existing, null, 2)}\n\nComputed checks:\n${JSON.stringify(checks, null, 2)}\n\nShould the candidate be added to the test set?`,
      });
      return parseReview(text);
    },
  };
}
