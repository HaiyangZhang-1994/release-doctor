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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Replays recorded answers from fixtures/llm, so the demo and the tests run without an API key.
 * The diagnosis is streamed in small chunks to behave like the live client.
 */
export function createReplayLlm({ fixturesDir, delayMs = 30 }) {
  return {
    mode: 'replay',
    async diagnose({ onText }) {
      const text = await readFile(join(fixturesDir, 'diagnosis.md'), 'utf8');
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

  return {
    mode: 'live',
    async diagnose({ source, failures, onText }) {
      const stream = client.beta.messages.stream({
        ...common,
        max_tokens: 8000,
        output_config: { effort: 'medium' },
        messages: [
          {
            role: 'user',
            content: `${describeContext({ source, failures, spec })}\n\nExplain the root cause of each failure for the on-call engineer in a few short paragraphs. Do not write the fix yet.`,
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
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
      return parsePatch(text);
    },
  };
}
