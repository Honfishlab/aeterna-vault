const url = new URL('/api/internal/archivist-intake', 'http://127.0.0.1:' + (process.env.PORT || '3000'));
const secret = process.env.INTAKE_WORKER_SECRET?.trim();
if (!secret) throw new Error('INTAKE_WORKER_SECRET is required.');

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

while (!stopping) {
  let delay = 3000;
  try {
    const response = await fetch(url,{method:'POST',headers:{Authorization:'Bearer ' + secret},signal:AbortSignal.timeout(10_000)});
    if (response.ok) {
      const result = await response.json();
      if (!result.enabled) delay = 8000;
    } else {
      await response.body?.cancel();
      console.warn('Intake worker HTTP status',response.status);
    }
  } catch (error) {
    if (!stopping) console.warn('Waiting for the intake endpoint',error.name);
  }
  if (!stopping) await new Promise(resolve => setTimeout(resolve,delay));
}
