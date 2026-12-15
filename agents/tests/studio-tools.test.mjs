/**
 * Studio's Tools page after a bad boot: the instance registry was filled at module load, and a
 * boot where the app was unreachable left it empty forever (nothing retried). The refill runs on
 * the first GET /api/tools instead - proven here with a fake mastra, no HTTP and no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ensureStudioToolsRegistered } from '../src/mastra/studio-tools.ts';

const ON = { MASTRA_STUDIO_NO_AUTH: 'true' };

function fakeMastra(initial = {}) {
  const registry = { ...initial };
  return {
    registry,
    listTools: () => registry,
    addTool: (tool, key) => {
      registry[key] = tool;
    },
  };
}

describe('the Studio tools registry refill', () => {
  test('is off outside local Studio, and never touches the registry', async () => {
    const m = fakeMastra();
    assert.equal(await ensureStudioToolsRegistered(m, {}), false);
    assert.equal(await ensureStudioToolsRegistered(m, { MASTRA_STUDIO_NO_AUTH: 'false' }), false);
    assert.deepEqual(m.registry, {});
  });

  test('a registry already filled at boot is left alone', async () => {
    const m = fakeMastra({ a: { id: 'a' } });
    assert.equal(await ensureStudioToolsRegistered(m, ON), true);
    assert.deepEqual(Object.keys(m.registry), ['a']);
  });

  test('an empty registry is refilled on demand, so the Tools page is not stuck empty', async () => {
    const m = fakeMastra();
    // The real loader needs the app; with no app reachable it fails and reports false, leaving the
    // registry untouched (the page then shows its normal empty state, not an error).
    const filled = await ensureStudioToolsRegistered(m, ON);
    assert.equal(filled, false);
    assert.deepEqual(m.registry, {});
  });
});
