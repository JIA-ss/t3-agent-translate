#!/usr/bin/env node
import { loadConfig, translationConfig } from '../src/config.mjs';
import { executablePath } from '../src/launch.mjs';
import { probeCompatibility } from '../src/compat.mjs';
import { usageReport } from '../src/usage.mjs';
import { fileURLToPath } from 'node:url';

const provider = process.argv[3] ?? 'codex';
const commands = { codex: 't3-codex-translate.mjs', claude: 't3-claude-translate.mjs', antigravity: 'agy' };
const action = process.argv[2];
if (action === 'usage') {
  try {
    const { translator } = await loadConfig();
    const report = usageReport(translator.usageDir, translator.rates);
    if (translator.peakRates) {
      report.peakScenario = usageReport(translator.usageDir, translator.peakRates).totals.cost;
    }
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error('Usage unavailable. Check translator.usageDir and private storage permissions.');
    process.exitCode = 1;
  }
} else if (action === 'compat' && ['codex', 'antigravity'].includes(provider)) {
  try {
    const config = await loadConfig();
    const result = await probeCompatibility(provider, await executablePath(config, provider));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error('Compatibility check failed. Check the configured executable.');
    process.exitCode = 1;
  }
} else if (action !== 'doctor' || !Object.hasOwn(commands, provider)) {
  console.log(
    'Usage: t3-agent-translate doctor [codex|claude|antigravity] | compat [codex|antigravity] | usage'
  );
  process.exitCode = 2;
} else {
  let step = 'configuration file';
  try {
    const cfg = await loadConfig();
    step = 'translation endpoint and credential';
    const parsed = await translationConfig(cfg.translator);
    step = 'provider executable';
    await executablePath(cfg, provider);
    console.log('Offline checks passed. No model contacted.');
    console.log(
      'Translation:',
      parsed.local ? 'loopback' : 'remote HTTPS',
      '| model language:',
      parsed.modelLanguage
    );
    if (parsed.context) {
      console.log(
        'Original chat history:',
        parsed.context.stateDir ? 'private local SQLite' : 'in memory',
        '| compaction:',
        parsed.context.compaction,
        '| safety limit:',
        parsed.context.maxChars,
        'character units'
      );
    } else console.log('Original chat history: off');
    console.log('T3 Command:', fileURLToPath(new URL(commands[provider], import.meta.url)));
  } catch {
    console.error('Check failed:', step + '. See config.example.json and README.');
    process.exitCode = 1;
  }
}
