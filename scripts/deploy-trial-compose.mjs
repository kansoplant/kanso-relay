/** Compose isolation validation for the M8.6 trial deploy CLI.
 *
 * Two fail-closed layers, because a regex over YAML is bypassable
 * (extra non-:80 ports, long/flow syntax, anchors, odd indentation):
 *  1. assertComposeShape — strict allowlist parse of the trial file.
 *     Anything the parser cannot prove safe (anchors, merge keys,
 *     extends/include, flow mappings, unknown keys, duplicate keys,
 *     non-standard indentation) is refused, not guessed at.
 *  2. assertCanonicalCompose — the model Compose itself renders
 *     (`config --no-interpolate --format json`, parsed in memory and
 *     never printed/logged: env_file values may ride along). This
 *     catches whatever YAML trickery layer 1 might have missed.
 * Only web may publish a host port: exactly 127.0.0.1:<port>:80/tcp.
 * api/postgres publish nothing. No network_mode/privileged/external
 * network or volume, no bind mounts: the trial stack stays isolated
 * from the Finance containers and the host. */
export class DeployError extends Error {}

export const PROJECT = 'kanso-relay-trial';
export const SERVICES = ['api', 'postgres', 'web'];
export const VOLUMES = ['kanso-relay-trial-assetdata', 'kanso-relay-trial-pgdata'];
export const NETWORK = 'kanso-relay-trial-net';
const ENV_FILE_NAME = '.env.trial';
const LOGICAL_VOLUMES = {
  relay_trial_pgdata: 'kanso-relay-trial-pgdata',
  relay_trial_assetdata: 'kanso-relay-trial-assetdata',
};
const SERVICE_VOLUMES = {
  postgres: ['relay_trial_pgdata:/var/lib/postgresql/data'],
  api: ['relay_trial_assetdata:/data/assets'],
  web: [],
};
const SERVICE_KEYS = {
  postgres: ['image', 'restart', 'environment', 'volumes', 'healthcheck', 'networks'],
  api: ['build', 'restart', 'env_file', 'environment', 'depends_on', 'volumes', 'networks'],
  web: ['build', 'restart', 'depends_on', 'networks', 'ports'],
};
const LIST_KEYS = ['ports', 'networks', 'volumes', 'env_file'];
// Keys that can publish host ports or escape the trial network/volume
// isolation, in any syntax (block, flow, quoted, any indentation).
const DANGEROUS = [
  'network_mode', 'privileged', 'pid', 'ipc', 'cgroup', 'devices',
  'device_cgroup_rules', 'cap_add', 'container_name', 'extends',
  'include', 'external', 'expose', 'profiles', 'deploy', 'driver',
  'driver_opts', 'ipam', 'volumes_from', 'runtime', 'userns_mode',
  'uts', 'security_opt', 'published', 'host_ip', 'secrets', 'configs',
  'credential_spec', 'isolation', 'attachable', 'internal',
];
const DANGEROUS_RE = new RegExp(
  `(?:^|[{,\\[\\s"'])["']?(${DANGEROUS.join('|')})["']?\\s*:`);
const PORTS_KEY_RE = /(?:^|[{,]\s*)["']?ports["']?\s*:/;

/** Read only the non-secret WEB_HOST_PORT from .env.trial. Duplicate or
 * malformed entries are refused: Compose would resolve them one way,
 * a lenient parser another, and the validated port must be the bound
 * port. Empty/absent falls back to the compose default 18700. */
export function parseWebPortInfo(envText) {
  let found = null;
  for (const rawLine of envText.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?WEB_HOST_PORT\s*=\s*(.*)$/);
    if (!match) continue;
    if (found) throw new DeployError('duplicate WEB_HOST_PORT in .env.trial; refusing to guess which port Compose would bind');
    const value = match[1].trim();
    if (value === '') { found = { port: 18700, fromEnvFile: false }; continue; }
    const digits = value.match(/^"(\d+)"$/)?.[1]
      ?? value.match(/^'(\d+)'$/)?.[1]
      ?? value.match(/^(\d+)(?:\s+#.*)?$/)?.[1];
    if (!digits || /^0\d/.test(digits)) {
      throw new DeployError(`malformed WEB_HOST_PORT in .env.trial (${value}); refusing to deploy on an unvalidated port`);
    }
    const port = Number(digits);
    if (port < 1024 || port > 65535) {
      throw new DeployError(`WEB_HOST_PORT ${port} is outside 1024-65535; refusing a privileged or invalid host port`);
    }
    found = { port, fromEnvFile: true };
  }
  return found ?? { port: 18700, fromEnvFile: false };
}

export function parseWebPort(envText) {
  return parseWebPortInfo(envText).port;
}

/** The published-port token must resolve to exactly webPort: a literal,
 * or ${WEB_HOST_PORT} interpolation whose value we have pinned (shell
 * override is stripped from the child env; duplicate/malformed env-file
 * entries are refused above). A placeholder default only matters when
 * the env file does not set the port. */
function assertPublishedToken(token, webPort, fromEnvFile) {
  const text = String(token);
  if (/^\d+$/.test(text)) {
    if (Number(text) !== webPort) {
      throw new DeployError(`web must publish exactly 127.0.0.1:${webPort}:80; refusing unexpected port mapping ${text}`);
    }
    return;
  }
  const placeholder = text.match(/^\$\{WEB_HOST_PORT(?::?-(\d+))?\}$/)
    ?? (text === '$WEB_HOST_PORT' ? [text, undefined] : null);
  if (!placeholder) {
    throw new DeployError(`web must publish exactly 127.0.0.1:${webPort}:80; refusing unexpected port mapping ${text}`);
  }
  if (!fromEnvFile && Number(placeholder[1]) !== webPort) {
    throw new DeployError(`web port placeholder ${text} does not resolve to ${webPort} without WEB_HOST_PORT in .env.trial; refusing`);
  }
}

function unquote(value) {
  const text = value.trim();
  const quoted = text.match(/^"([^"]*)"$/) ?? text.match(/^'([^']*)'$/);
  return quoted ? quoted[1] : text;
}

function keyOf(content) {
  const match = content.match(/^["']?([A-Za-z0-9_-]+)["']?\s*:(?:\s+(.*))?$/);
  return match ? { key: match[1], value: match[2] ?? '' } : null;
}

/** Layer 1: strict allowlist parse of docker-compose.trial.yml. */
export function assertComposeShape(text, webPort, { fromEnvFile = false } = {}) {
  const entries = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = raw.match(/^[ \t]*/)[0];
    if (indent.includes('\t')) throw new DeployError('compose file uses tab indentation; refusing to guess its structure');
    entries.push({ indent: indent.length, content: raw.trim() });
  }
  for (const { content } of entries) {
    if (/(^|\s)(&[A-Za-z0-9_-]+|\*[A-Za-z0-9_-]+|<<\s*:|!![A-Za-z]+)/.test(content)) {
      throw new DeployError('compose file uses YAML anchors/aliases/merge keys/tags; refusing a shape that can hide port or network settings');
    }
    const dangerous = content.match(DANGEROUS_RE);
    if (dangerous) {
      throw new DeployError(`compose key "${dangerous[1]}" can escape trial isolation; refusing this compose file`);
    }
  }
  const portsKeys = entries.filter(({ content }) => PORTS_KEY_RE.test(content)).length;
  if (portsKeys !== 1) {
    throw new DeployError(`compose file must contain exactly one ports: key (web only); found ${portsKeys} — refusing unexpected port mappings`);
  }

  const seenTop = new Set();
  const sections = { services: {}, volumes: {}, networks: {} };
  const service = {};
  let top = null;
  let section = null;
  let serviceKey = null;
  for (const { indent, content } of entries) {
    if (indent === 0) {
      const parsed = keyOf(content);
      if (!parsed || !['name', 'services', 'volumes', 'networks'].includes(parsed.key)) {
        throw new DeployError(`unexpected top-level compose key in "${content}"; refusing a different stack`);
      }
      if (seenTop.has(parsed.key)) throw new DeployError(`duplicate top-level compose key "${parsed.key}"; refusing`);
      seenTop.add(parsed.key);
      top = parsed.key; section = null; serviceKey = null;
      if (top === 'name' && unquote(parsed.value) !== PROJECT) {
        throw new DeployError(`compose project name is not ${PROJECT}; refusing a different stack`);
      }
      if (top !== 'name' && parsed.value !== '') {
        throw new DeployError(`top-level "${top}" must be a block mapping; refusing flow-style compose`);
      }
      continue;
    }
    if (indent === 2) {
      const parsed = keyOf(content);
      if (!top || top === 'name' || !parsed || parsed.value !== '') {
        throw new DeployError(`unexpected compose entry "${content}"; refusing a shape that cannot be proven safe`);
      }
      if (sections[top][parsed.key]) throw new DeployError(`duplicate compose ${top} entry "${parsed.key}"; refusing`);
      sections[top][parsed.key] = {};
      section = parsed.key; serviceKey = null;
      if (top === 'services') service[section] = { keys: new Set(), lists: {}, dependsOn: [] };
      continue;
    }
    if (indent === 4) {
      const parsed = keyOf(content);
      if (!section || !parsed) throw new DeployError(`unexpected compose entry "${content}"; refusing`);
      if (top === 'services') {
        if (!SERVICE_KEYS[section]?.includes(parsed.key)) {
          throw new DeployError(`compose service ${section} has unexpected key "${parsed.key}"; only web may publish a port, on loopback — refusing`);
        }
        if (service[section].keys.has(parsed.key)) {
          throw new DeployError(`duplicate key "${parsed.key}" in compose service ${section}; refusing`);
        }
        service[section].keys.add(parsed.key);
        serviceKey = parsed.key;
        if (LIST_KEYS.includes(parsed.key) && parsed.value !== '') {
          throw new DeployError(`compose ${section}.${parsed.key} must be a block list; refusing flow-style value`);
        }
        if (LIST_KEYS.includes(parsed.key)) service[section].lists[parsed.key] = [];
      } else {
        if (parsed.key !== 'name') {
          throw new DeployError(`unexpected key "${parsed.key}" in compose ${top}.${section}; refusing external/driver-backed isolation escape`);
        }
        sections[top][section].name = unquote(parsed.value);
        serviceKey = null;
      }
      continue;
    }
    if (indent % 2 === 1 || indent < 6) {
      throw new DeployError(`compose entry "${content}" uses non-standard indentation; refusing a shape that cannot be proven safe`);
    }
    // indent >= 6: nested content of a service key.
    if (top !== 'services' || !section || !serviceKey) {
      throw new DeployError(`unexpected nested compose entry "${content}"; refusing`);
    }
    if (LIST_KEYS.includes(serviceKey)) {
      if (indent !== 6 || !content.startsWith('- ')) {
        throw new DeployError(`compose ${section}.${serviceKey} must be a flat list of scalars; refusing long/flow syntax`);
      }
      service[section].lists[serviceKey].push(unquote(content.slice(2)));
    } else if (serviceKey === 'depends_on' && indent === 6) {
      const dep = content.startsWith('- ') ? unquote(content.slice(2)) : keyOf(content)?.key;
      if (!dep) throw new DeployError(`unexpected depends_on entry "${content}"; refusing`);
      service[section].dependsOn.push(dep);
    }
  }

  if (JSON.stringify(Object.keys(sections.services).sort()) !== JSON.stringify(SERVICES)) {
    throw new DeployError(`unexpected compose services [${Object.keys(sections.services).join(', ')}]; expected exactly [${SERVICES.join(', ')}]`);
  }
  if (JSON.stringify(Object.keys(sections.networks)) !== JSON.stringify(['relay_trial_net'])
    || sections.networks.relay_trial_net.name !== NETWORK) {
    throw new DeployError(`compose network is not pinned to ${NETWORK}; refusing a different stack`);
  }
  for (const [logical, pinned] of Object.entries(LOGICAL_VOLUMES)) {
    if (sections.volumes[logical]?.name !== pinned) {
      throw new DeployError(`compose volume ${logical} is not pinned to ${pinned}; refusing a different stack`);
    }
  }
  if (Object.keys(sections.volumes).length !== 2) {
    throw new DeployError('unexpected compose volumes; refusing a different stack');
  }
  for (const svc of SERVICES) {
    const lists = service[svc].lists;
    if (JSON.stringify(lists.networks ?? []) !== JSON.stringify(['relay_trial_net'])) {
      throw new DeployError(`compose service ${svc} must attach to relay_trial_net only; refusing extra/external networks`);
    }
    if (JSON.stringify(lists.volumes ?? []) !== JSON.stringify(SERVICE_VOLUMES[svc])) {
      throw new DeployError(`compose service ${svc} volumes must be exactly [${SERVICE_VOLUMES[svc].join(', ') || 'none'}]; refusing bind mounts or foreign volumes`);
    }
    const expectedEnv = svc === 'api' ? [ENV_FILE_NAME] : [];
    if (JSON.stringify(lists.env_file ?? []) !== JSON.stringify(expectedEnv)) {
      throw new DeployError(`compose service ${svc} env_file must be exactly [${expectedEnv.join(', ') || 'none'}]; refusing foreign env files`);
    }
    for (const dep of service[svc].dependsOn) {
      if (!SERVICES.includes(dep) || dep === svc) {
        throw new DeployError(`compose service ${svc} depends on unexpected service "${dep}"; refusing`);
      }
    }
  }
  const webPorts = service.web.lists.ports ?? [];
  if (webPorts.length !== 1) {
    throw new DeployError(`web must publish exactly one port, 127.0.0.1:${webPort}:80; found ${webPorts.length} mappings — refusing`);
  }
  const mapping = webPorts[0].match(/^127\.0\.0\.1:(.+):80$/);
  if (!mapping) {
    throw new DeployError(`web must publish exactly 127.0.0.1:${webPort}:80; refusing unexpected port mapping ${webPorts[0]}`);
  }
  assertPublishedToken(mapping[1], webPort, fromEnvFile);
}

const isEmpty = (v) => v == null || v === false || v === ''
  || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && Object.keys(v).length === 0);

/** Layer 2: validate the canonical model Compose renders. Tolerant of
 * rendering variants (object/array networks, string/object volumes,
 * omitted defaults), strict about anything that binds a host port or
 * leaves the trial network/volumes. */
export function assertCanonicalCompose(config, webPort, { fromEnvFile = false } = {}) {
  const fail = (msg) => { throw new DeployError(`canonical compose config ${msg}; refusing to deploy`); };
  if (!config || typeof config !== 'object') fail('is not an object');
  if (config.name != null && config.name !== PROJECT) fail(`project name is not ${PROJECT}`);
  if (!isEmpty(config.secrets) || !isEmpty(config.configs)) fail('declares secrets/configs');
  const services = config.services ?? {};
  if (JSON.stringify(Object.keys(services).sort()) !== JSON.stringify(SERVICES)) {
    fail(`services are not exactly [${SERVICES.join(', ')}]`);
  }
  const networks = config.networks ?? {};
  if (JSON.stringify(Object.keys(networks)) !== JSON.stringify(['relay_trial_net'])) {
    fail('networks are not exactly [relay_trial_net]');
  }
  const net = networks.relay_trial_net ?? {};
  if (net.name !== NETWORK) fail(`network name is not ${NETWORK}`);
  if (!isEmpty(net.external) || !isEmpty(net.driver_opts) || net.attachable === true
    || net.internal === true || (net.driver != null && net.driver !== 'bridge')) {
    fail('network is external or driver-backed');
  }
  const volumes = config.volumes ?? {};
  if (JSON.stringify(Object.keys(volumes).sort())
    !== JSON.stringify(Object.keys(LOGICAL_VOLUMES).sort())) {
    fail('volumes are not exactly the two trial volumes');
  }
  for (const [logical, pinned] of Object.entries(LOGICAL_VOLUMES)) {
    const vol = volumes[logical] ?? {};
    if (vol.name !== pinned) fail(`volume ${logical} name is not ${pinned}`);
    if (!isEmpty(vol.external) || !isEmpty(vol.driver_opts)
      || (vol.driver != null && vol.driver !== 'local')) {
      fail(`volume ${logical} is external or bind-backed`);
    }
  }
  for (const svc of SERVICES) {
    const def = services[svc] ?? {};
    for (const key of ['network_mode', 'pid', 'ipc', 'cgroup', 'devices', 'cap_add',
      'container_name', 'profiles', 'volumes_from', 'runtime', 'userns_mode',
      'security_opt', 'secrets', 'configs', 'expose']) {
      if (key === 'network_mode' && def[key] === 'default') continue;
      if (svc === 'web' && key === 'expose'
        && JSON.stringify((def.expose ?? []).map(String)) === JSON.stringify(['80'])) continue;
      if (!isEmpty(def[key])) fail(`service ${svc} sets ${key}`);
    }
    if (def.privileged === true) fail(`service ${svc} is privileged`);
    const svcNetworks = Array.isArray(def.networks) ? def.networks : Object.keys(def.networks ?? {});
    if (JSON.stringify(svcNetworks) !== JSON.stringify(['relay_trial_net'])) {
      fail(`service ${svc} networks are not exactly [relay_trial_net]`);
    }
    const svcVolumes = (def.volumes ?? []).map((v) => (typeof v === 'string'
      ? v
      : `${v.type === 'volume' ? v.source : `!${v.type}`}:${v.target}`));
    if (JSON.stringify(svcVolumes) !== JSON.stringify(SERVICE_VOLUMES[svc])) {
      fail(`service ${svc} volumes are not exactly the pinned trial volumes`);
    }
    const ports = def.ports ?? [];
    if (!Array.isArray(ports)) fail(`service ${svc} ports is not a list`);
    if (svc !== 'web' && ports.length !== 0) {
      fail(`service ${svc} publishes a host port; only web may, on loopback`);
    }
    if (svc === 'web') {
      if (ports.length !== 1) fail(`web publishes ${ports.length} ports, expected exactly one`);
      const [port] = ports;
      if (typeof port === 'string') {
        // Docker Compose v5.8.1 renders the canonical model with the web
        // port in short form ("127.0.0.1:<published>:80", optionally
        // "/tcp"; with --no-interpolate the published token may still be
        // the WEB_HOST_PORT placeholder) instead of the long-form object.
        // Accept only that exact loopback mapping; wildcard host, wrong
        // published/target, ranges and non-tcp protocols all fail here.
        const mapping = port.match(
          /^127\.0\.0\.1:(\d+|\$\{WEB_HOST_PORT(?::?-\d+)?\}|\$WEB_HOST_PORT):80(?:\/tcp)?$/);
        if (!mapping) fail(`web port short form is not exactly 127.0.0.1:${webPort}:80`);
        assertPublishedToken(mapping[1], webPort, fromEnvFile);
      } else {
        if (!port || typeof port !== 'object') fail('web port is not in canonical long form');
        if (port.host_ip !== '127.0.0.1') fail('web port host_ip is not 127.0.0.1');
        if (Number(port.target) !== 80) fail('web port target is not 80');
        if (port.protocol != null && port.protocol !== 'tcp') fail('web port protocol is not tcp');
        if (port.mode != null && port.mode !== 'host') fail('web port mode is not host');
        assertPublishedToken(port.published ?? '', webPort, fromEnvFile);
      }
    }
  }
}
