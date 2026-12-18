import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

function readTrimmed(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const value = fs.readFileSync(filePath, 'utf8').trim();
  return value || null;
}

function unquote(value) {
  const s = value.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
    return s.slice(1, -1);
  }
  return s;
}

export function parseCliproxyYaml(content) {
  const result = { apiKey: null, managementKey: null };
  let section = null;
  let inApiKeys = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '');
    if (!line.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      section = trimmed.endsWith(':') ? trimmed.slice(0, -1) : null;
      inApiKeys = false;
      continue;
    }
    if (section === 'access') {
      if (trimmed === 'api-keys:') {
        inApiKeys = true;
        continue;
      }
      if (inApiKeys && trimmed.startsWith('- ')) {
        if (!result.apiKey) result.apiKey = unquote(trimmed.slice(2));
        continue;
      }
      if (!trimmed.startsWith('-')) inApiKeys = false;
    }
    if (section === 'management' && trimmed.startsWith('secret-key:')) {
      result.managementKey = unquote(trimmed.slice('secret-key:'.length));
    }
  }
  return result;
}

export function defaultConfigDir(env = process.env, home = homedir()) {
  if (env.CLIPROXY_CONFIG_DIR) return env.CLIPROXY_CONFIG_DIR;
  if (process.platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'cli-proxy');
  return path.join(home, '.config', 'cli-proxy');
}

export function defaultStateDir(env = process.env, home = homedir()) {
  if (env.REVOLVER_STATE_DIR) return env.REVOLVER_STATE_DIR;
  if (process.platform === 'win32' && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'revolver');
  return path.join(home, '.local', 'state', 'revolver');
}

export function loadConfig(env = process.env, home = homedir()) {
  const configDir = defaultConfigDir(env, home);
  const configYamlPath = env.CLIPROXY_CONFIG || path.join(configDir, 'config.yaml');
  const yaml = fs.existsSync(configYamlPath)
    ? parseCliproxyYaml(fs.readFileSync(configYamlPath, 'utf8'))
    : { apiKey: null, managementKey: null };

  let legacyKey = null;
  const legacyAuth = path.join(home, '.codex-t3', 'cliproxy', 'auth.json');
  if (fs.existsSync(legacyAuth)) {
    try {
      legacyKey = JSON.parse(fs.readFileSync(legacyAuth, 'utf8')).OPENAI_API_KEY || null;
    } catch {
      /* ignore malformed legacy file */
    }
  }

  const apiKey =
    env.REVOLVER_API_KEY ||
    readTrimmed(path.join(configDir, 'api-key')) ||
    yaml.apiKey ||
    legacyKey;

  const managementKey =
    env.CLIPROXY_MANAGEMENT_KEY ||
    readTrimmed(path.join(configDir, 'management-key')) ||
    yaml.managementKey;

  if (!apiKey) {
    throw new Error(
      `CLIProxy API key unavailable. Set REVOLVER_API_KEY or run "python3 cli-revolver.py install" (checked ${configYamlPath}).`,
    );
  }
  if (!managementKey) {
    throw new Error(
      `CLIProxy management key unavailable. Set CLIPROXY_MANAGEMENT_KEY or run "python3 cli-revolver.py install" (checked ${configYamlPath}).`,
    );
  }

  return {
    apiKey,
    managementKey,
    cliproxyUrl: (env.CLIPROXY_URL || 'http://127.0.0.1:8317').replace(/\/+$/, ''),
    host: env.REVOLVER_HOST || '127.0.0.1',
    port: Number(env.REVOLVER_PORT || 18317),
    stateDir: defaultStateDir(env, home),
  };
}
