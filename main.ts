// Sandbox entrypoint (program/v1, Node 22, standard library only).
// The live bot runs on the entrant's own machine (bot.mjs); inside the
// grader sandbox this program only hands over the bind receipt:
// PREDICTED.json from the repository root, copied to /output.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const repoDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(repoDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
  console.log('PREDICTED.json copied to output');
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${repoDir}: ${(err as Error).message}`);
  process.exit(1);
}
