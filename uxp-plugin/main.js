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
const ANSWER_WITHIN_MS = 1000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const baseUrl = (port) => `http://127.0.0.1:${port}`;

let polling = false;
const livePorts = new Set();
/** Ports that have not answered yet. */
const asked = new Set();
/** Commands wait here: Photoshop runs a single modal command at a time. */
const commands = [];
let lastScanAt = 0;
let scanning = false;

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

async function pollPort(port) {
  if (asked.has(port)) return;
  asked.add(port);
  let live = false;
  try {
    const res = await fetch(`${baseUrl(port)}/poll`);
    live = res.ok || res.status === 204;
    if (res.ok && res.status !== 204) {
      const cmd = await res.json();
      if (cmd?.id) commands.push({ port, cmd });
    }
  } catch {
    // No MCP server on this port.
  }
  asked.delete(port);
  if (live) livePorts.add(port);
  else livePorts.delete(port);
}

/** Runs beside the polling: a port that never answers must not hold up the others. */
function scan() {
  if (scanning || Date.now() - lastScanAt < SCAN_EVERY_MS) return;
  scanning = true;
  lastScanAt = Date.now();
  const others = PORTS.filter((port) => !livePorts.has(port));
  Promise.all(others.map((port) => Promise.race([pollPort(port), wait(ANSWER_WITHIN_MS)]))).then(() => {
    scanning = false;
  });
}

async function pollOnce() {
  scan();
  await Promise.race([Promise.all([...livePorts].map(pollPort)), wait(ANSWER_WITHIN_MS)]);
  while (commands.length > 0) {
    const { port, cmd } = commands.shift();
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
    await wait(POLL_EVERY_MS);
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
