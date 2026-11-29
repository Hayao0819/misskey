import { readFileSync } from 'node:fs';

const tag = process.argv[2];
const lines = readFileSync(0, 'utf8').split('\n');
const start = lines.findIndex(line => line === `## ${tag}` || line.startsWith(`## ${tag} (`));
if (start < 0) throw new Error('The release needs a CHANGELOG.md section matching its tag.');
const next = lines.findIndex((line, i) => i > start && line.startsWith('## '));
const notes = lines.slice(start + 1, next < 0 ? undefined : next).join('\n').trim();
if (!notes) throw new Error('The release notes are empty.');
process.stdout.write(`${notes}\n`);
