import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scenarios = [
  'processes a horizontal video with audio through the worker',
  'processes a vertical video',
  'processes a video without audio',
  'rejects a corrupt upload as a permanent media failure',
  'drops the lease during processing and retries on a new attempt',
  'retries when one derivative upload fails and publishes the next attempt',
  'rolls back the final transaction and can publish a later attempt',
];

const required = [
  ['INTEGRATION_DATABASE_CONFIRM', 'pacificvido-integration'],
  ['PIPELINE_TEST_CONFIRM', 'pacificvido-pipeline'],
  ['R2_DEV_INTEGRATION', 'confirm-pacificvido-dev-videos'],
];

const root = fileURLToPath(new URL('..', import.meta.url));
const resultsDirectory = new URL('../test-results/', import.meta.url);
const only = process.argv[2];
const selected = only === undefined ? scenarios : scenarios.filter((name) => name === only);

const missing = required.filter(([name, expected]) => process.env[name] !== expected);
if (missing.length > 0 || typeof process.env.INTEGRATION_DATABASE_URL !== 'string' || process.env.INTEGRATION_DATABASE_URL.length === 0) {
  console.error(
    'Pipeline scenarios were not run. Set INTEGRATION_DATABASE_URL, INTEGRATION_DATABASE_CONFIRM=pacificvido-integration, PIPELINE_TEST_CONFIRM=pacificvido-pipeline, and R2_DEV_INTEGRATION=confirm-pacificvido-dev-videos.',
  );
  process.exitCode = 1;
} else if (only !== undefined && selected.length !== 1) {
  console.error('Unknown pipeline scenario.');
  process.exitCode = 1;
} else {
  await mkdir(resultsDirectory, { recursive: true });
  for (const name of selected) {
    const started = Date.now();
    const output = await runScenario(name);
    const passed =
      output.code === 0 &&
      /Tests\s+[1-9]\d* passed/.test(output.text) &&
      !/Tests[^\n]*[1-9]\d* failed/.test(output.text) &&
      !/No test files found/.test(output.text);
    const result = {
      name,
      code: output.code,
      passed,
      ms: Date.now() - started,
    };
    await writeFile(scenarioPath(name), `${JSON.stringify(result, null, 2)}\n`);
    if (!passed) {
      console.error(`Scenario failed: ${name} (exit ${output.code ?? 'null'})`);
    } else {
      console.log(`Scenario passed: ${name}`);
    }
  }
  const results = [];
  for (const name of scenarios) {
    const stored = await readResult(name);
    if (stored !== undefined) {
      results.push(stored);
    }
  }
  await writeFile(new URL('pipeline-scenarios.json', resultsDirectory), `${JSON.stringify(results, null, 2)}\n`);
  const failed = results.filter((item) => !item.passed);
  console.log(JSON.stringify(results, null, 2));
  const complete = results.length === scenarios.length && failed.length === 0;
  if (only !== undefined) {
    const current = results.find((item) => item.name === only);
    console.log(current?.passed === true ? 'PIPELINE_SCENARIO_PASSED' : 'PIPELINE_SCENARIO_FAILED');
    if (current?.passed !== true) {
      process.exitCode = 1;
    }
  } else {
    console.log(complete ? 'PIPELINE_SCENARIOS_DONE' : 'PIPELINE_SCENARIOS_INCOMPLETE');
    if (!complete) {
      process.exitCode = 1;
    }
  }
}

function scenarioPath(name) {
  const index = String(scenarios.indexOf(name) + 1).padStart(2, '0');
  return new URL(`pipeline-scenario-${index}.json`, resultsDirectory);
}

async function readResult(name) {
  try {
    const { readFile } = await import('node:fs/promises');
    return JSON.parse(await readFile(scenarioPath(name), 'utf8'));
  } catch {
    return undefined;
  }
}

function runScenario(name) {
  const vitest = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        vitest,
        'run',
        '--config',
        path.join(root, 'vitest.config.pipeline.ts'),
        '-t',
        name,
      ],
      {
        cwd: root,
        env: process.env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let text = '';
    const timer = setInterval(() => {
      console.log(`scenario still running: ${name}`);
    }, 15_000);
    const finish = (code) => {
      clearInterval(timer);
      resolve({ code, text });
    };
    child.stdout.on('data', (chunk) => {
      const value = String(chunk);
      text += value;
      process.stdout.write(value);
    });
    child.stderr.on('data', (chunk) => {
      const value = String(chunk);
      text += value;
      process.stderr.write(value);
    });
    child.on('close', (code) => {
      finish(code);
    });
    child.on('error', () => {
      finish(1);
    });
  });
}
