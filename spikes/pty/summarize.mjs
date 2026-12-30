// Turns SPIKE-* lines from a log into a Markdown table (stdout and $GITHUB_STEP_SUMMARY). Throwaway spike code.
import { appendFileSync, readFileSync } from 'node:fs';

const lines = readFileSync(process.argv[2], 'utf8').split(/\r?\n/);
const parse = (prefix) => lines.filter((l) => l.startsWith(prefix)).map((l) => JSON.parse(l.slice(prefix.length)));
const installs = new Map(parse('SPIKE-INSTALL ').map((i) => [i.label, i]));
const results = parse('SPIKE-RESULT ');
const agents = parse('SPIKE-AGENT ');
const mark = (c) => (c === undefined ? '–' : c.ok ? 'ok' : '**FAIL**');
const CHECKS = ['load', 'spawn', 'osc9', 'osc777', 'bell', 'input', 'resize', 'exitCode', 'argsDirect', 'cmdShimDirect', 'cmdShimViaCmdExe', 'kill', 'killTree', 'killGroup'];

let md = '';
if (results.length > 0) {
  const r0 = results[0];
  md += `### PTY candidates on ${r0.platform ?? process.platform}-${r0.arch ?? process.arch}, Node ${r0.node ?? process.version}\n\n`;
  md += `| candidate | install | compiled | ${CHECKS.join(' | ')} |\n|${'---|'.repeat(CHECKS.length + 3)}\n`;
  for (const r of results) {
    const i = installs.get(r.label);
    const install = i === undefined ? '?' : i.installOk ? `ok ${i.installMs} ms` : '**FAIL**';
    md += `| ${r.label} | ${install} | ${r.compiled === undefined ? '–' : r.compiled ? 'yes' : 'no'} | ${CHECKS.map((c) => mark(r.checks?.[c])).join(' | ')} |\n`;
  }
  const details = results.flatMap((r) => Object.entries(r.checks ?? {}).filter(([, c]) => !c.ok).map(([name, c]) => `- ${r.label} / ${name}: \`${JSON.stringify(c).slice(0, 400)}\``));
  if (details.length > 0) md += `\nFailures:\n\n${details.join('\n')}\n`;
}
if (agents.length > 0) {
  md += `\n### Agents on ${agents[0].platform}, Node ${agents[0].node}\n\n`;
  for (const a of agents.filter((x) => x.kind !== 'fixture')) {
    const rest = { ...a };
    for (const key of ['kind', 'platform', 'node']) delete rest[key];
    const kind = a.kind;
    md += `- **${kind}** \`${JSON.stringify(rest).slice(0, 600)}\`\n`;
  }
}
process.stdout.write(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
