import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo {
  version: string;
  commit: string;
  sdkVersion: string;
  approvalVersion: string;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(MODULE_DIR, '..');

function readJsonVersion(filePath: string): string | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim()
      ? parsed.version.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

function readBuildCommit(): string {
  const envCommit = (
    process.env.BUILD_COMMIT ||
    process.env.GIT_COMMIT ||
    process.env.SOURCE_COMMIT ||
    ''
  ).trim();
  if (envCommit && /^[0-9a-fA-F]{7,40}(?:-dirty)?$/.test(envCommit)) {
    return envCommit;
  }

  for (const candidate of [
    path.join(MODULE_DIR, 'build-info.json'),
    path.join(ROOT_DIR, 'dist', 'build-info.json'),
  ]) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(raw) as { commit?: unknown };
      if (typeof parsed.commit === 'string' && parsed.commit.trim()) {
        return parsed.commit.trim();
      }
    } catch {
      // try next source
    }
  }

  return 'unknown';
}

let cachedInfo: BuildInfo | undefined;

export function getBuildInfo(): BuildInfo {
  if (cachedInfo) return cachedInfo;
  cachedInfo = {
    version: readJsonVersion(path.join(ROOT_DIR, 'package.json')) ?? '0.0.0',
    commit: readBuildCommit(),
    sdkVersion:
      readJsonVersion(
        path.join(ROOT_DIR, 'node_modules', '@modelcontextprotocol', 'server', 'package.json')
      ) ?? 'unknown',
    approvalVersion:
      readJsonVersion(
        path.join(ROOT_DIR, 'node_modules', 'mcp-approval', 'package.json')
      ) ?? 'unknown',
  };
  return cachedInfo;
}
