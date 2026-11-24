/**
 * Start TicketFlow's app alongside its local Studio, one command.
 *
 * Why a script: Studio's agents sidecar reaches the app's dev-only eval route
 * (POST /api/assistant/eval/run) to open a run as a seeded eval account, and the app only
 * registers that route with BOTH switches set. `docker compose -f docker-compose.yml -f
 * docker-compose.studio.yml up -d app agents-studio` sometimes leaves the `app` container on an
 * image/config from before those switches existed (compose only recreates on a changed config
 * hash, and a re-created app container can come back without them). The result was Studio showing
 * no tools ("No assistant run") while the sidecar's own configuration looked right.
 *
 * This starts the stack and then PROVES the route is live, recreating the app once if it is not.
 * Idempotent: running it again while everything works changes nothing.
 */
import { execFileSync } from 'node:child_process';

const compose = ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.studio.yml'];

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', ...options });
}

function evalRouteStatus() {
  // Answered from INSIDE the sidecar, on the same network path Studio uses.
  const probe = [
    "fetch('http://app:5000/api/assistant/eval/run',{method:'POST',headers:{'content-type':'application/json'},",
    "body:JSON.stringify({userId:'eval-staff',agentId:'ticket-assistant'})})",
    ".then(r=>console.log('STATUS:'+r.status)).catch(()=>console.log('STATUS:down'))",
  ].join('');
  // `status: down` because object properties are snake_case: eval_runs_enabled and
  // is_assistant_enabled, which is exactly what this checks.
  const output = docker(['exec', 'ticketflow-main-agents-studio-1', 'node', '-e', probe]);
  const match = /STATUS:(\d+|down)/.exec(output);
  return match?.[1] ?? 'down';
}

console.log('[studio] starting TicketFlow app + Studio...');
docker([...compose, 'up', '-d', 'app', 'agents-studio'], { stdio: 'inherit' });

docker(['restart', 'ticketflow-main-agents-studio-1'], { stdio: 'inherit' });

let status = 'down';
for (let attempt = 0; attempt < 45; attempt += 1) {
  status = evalRouteStatus();
  if (status !== 'down') break;
  await new Promise((resolve) => setTimeout(resolve, 2000));
}

if (status === '404') {
  console.log('[studio] the app has no eval route (it is running an older configuration); recreating it once...');
  docker([...compose, 'up', '-d', '--force-recreate', 'app'], { stdio: 'inherit' });
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    status = evalRouteStatus();
    if (status !== 'down') break;
  }
}

if (status === '200') {
  console.log('[studio] ready: http://localhost:4111 (Studio can list TicketFlow tools)');
} else {
  console.error(
    `[studio] the app refused the Studio run (${status}). Check that ASSISTANT_ENABLED, EVAL_RUNS_ENABLED and${'\n'}` +
    'MASTRA_STUDIO_RUNS are true for the app container (docker exec ticketflow-main-app-1 printenv | findstr EVAL).',
  );
  process.exitCode = 1;
}
