// Test stand-in for `notify`: appends its arguments after the output file as one JSON line.
import { appendFileSync } from 'node:fs';
const [out, ...args] = process.argv.slice(2);
appendFileSync(out, `${JSON.stringify(args)}\n`);
