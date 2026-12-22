import { buildExtension } from './build.mjs';
import { packExtension } from './pack.mjs';

if (process.argv[2] === '--pack') {
  await packExtension(buildExtension);
} else {
  await buildExtension();
}
