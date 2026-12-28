import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../node_modules/vinext/dist/cli.js',import.meta.url));
const app = spawn(process.execPath,[cli,'start',...process.argv.slice(2)],{stdio:'inherit'});
const startWorker = Boolean(process.env.INTAKE_WORKER_SECRET?.trim()) || process.env.ARCHIVIST_INTAKE_ENABLED === 'true';
const workers = [app];
if (startWorker) {
  workers.push(spawn(process.execPath,[fileURLToPath(new URL('./run-intake-worker.mjs',import.meta.url))],{stdio:'inherit'}));
}

let exiting = false;
function finish(code) {
  if (exiting) return;
  exiting = true;
  for (const child of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  process.exitCode = code;
  setTimeout(() => {
    for (const child of workers) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  },8000).unref();
}

for (const child of workers) {
  child.once('error',error => { console.error('Aeterna process startup failed',error.code); finish(1); });
  child.once('exit',(code,signal) => finish(code ?? (signal === 'SIGTERM' ? 143 : 1)));
}
process.once('SIGINT',() => finish(130));
process.once('SIGTERM',() => finish(143));
