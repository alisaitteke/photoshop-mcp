/**
 * Photoshop MCP UXP Bridge — polls the MCP HTTP servers and runs batchPlay commands.
 * Load via Adobe UXP Developer Tools (Add Plugin → uxp-plugin/manifest.json → Load or Load & Watch from ••• menu).
 */
const { entrypoints } = require('uxp');
const photoshop = require('photoshop');
const { action } = photoshop;

/**
 * Every MCP server takes the first free port from here on, and some hosts start more
 * than one server, so all of them are polled. manifest.json must list the same ports.
 */
const FIRST_PORT = 38452;
const PORT_COUNT = 10;
const PORTS = Array.from({ length: PORT_COUNT }, (_, i) => FIRST_PORT + i);
const POLL_EVERY_MS = 400;
/** Looks for new servers. The server calls the plugin gone after 3 seconds without a poll. */
const SCAN_EVERY_MS = 2000;

const baseUrl = (port) => `http://127.0.0.1:${port}`;

let polling = false;
let livePorts = new Set();
let lastScanAt = 0;

async function postResult(port, payload) {
  await fetch(`${baseUrl(port)}/result`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function neuralDescriptors(filter, params) {
  const smoothness = params.smoothness ?? 50;
  const blur = params.blur ?? 50;

  switch (filter) {
    case 'skin_smoothing':
      return [
        {
          _obj: 'neuralGalleryFilters',
          neuralGalleryFilters: {
            _obj: 'skinSmoothing',
            smoothness,
            blur,
          },
        },
      ];
    case 'harmonize':
      return [
        {
          _obj: 'neuralGalleryFilters',
          neuralGalleryFilters: {
            _obj: 'harmonization',
          },
        },
      ];
    case 'depth_blur':
      return [
        {
          _obj: 'neuralGalleryFilters',
          neuralGalleryFilters: {
            _obj: 'depthBlur',
          },
        },
      ];
    case 'super_zoom':
      return [
        {
          _obj: 'neuralGalleryFilters',
          neuralGalleryFilters: {
            _obj: 'superZoom',
          },
        },
      ];
    case 'colorize':
      return [
        {
          _obj: 'neuralGalleryFilters',
          neuralGalleryFilters: {
            _obj: 'colorize',
          },
        },
      ];
    default:
      throw new Error(`Unknown neural filter: ${filter}`);
  }
}

async function handleCommand(port, cmd) {
  const { id, action: cmdAction, params = {} } = cmd;

  try {
    if (cmdAction === 'neural_filter') {
      const descriptors = neuralDescriptors(params.filter, params);
      const result = await action.batchPlay(descriptors, {
        synchronousExecution: true,
        modalBehavior: 'execute',
      });
      await postResult(port, { id, ok: true, data: result });
      return;
    }

    await postResult(port, { id, ok: false, error: `unknown_action:${cmdAction}` });
  } catch (error) {
    await postResult(port, {
      id,
      ok: false,
      error: error?.message || String(error),
    });
  }
}

/** Resolves to whether a server answered, plus the command it had waiting. */
async function pollPort(port) {
  try {
    const res = await fetch(`${baseUrl(port)}/poll`);
    if (res.status === 204) return { port, live: true };
    if (!res.ok) return { port, live: false };
    return { port, live: true, cmd: await res.json() };
  } catch {
    return { port, live: false };
  }
}

async function pollOnce() {
  const scan = Date.now() - lastScanAt >= SCAN_EVERY_MS;
  if (scan) lastScanAt = Date.now();
  const answers = await Promise.all((scan ? PORTS : [...livePorts]).map(pollPort));
  livePorts = new Set(answers.filter((answer) => answer.live).map((answer) => answer.port));
  // One at a time: Photoshop runs a single modal command.
  for (const { port, cmd } of answers) {
    if (!cmd?.id) continue;
    try {
      await handleCommand(port, cmd);
    } catch {
      // That server went away before it got its result.
    }
  }
}

async function pollLoop() {
  if (polling) return;
  polling = true;
  while (polling) {
    await pollOnce();
    await new Promise((r) => setTimeout(r, POLL_EVERY_MS));
  }
}

entrypoints.setup({
  panels: {
    bridgePanel: {
      show() {
        pollLoop();
      },
      hide() {
        polling = false;
      },
    },
  },
});

pollLoop();
