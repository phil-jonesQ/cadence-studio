import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = join(root, 'package.json');
const tauriConfigPath = join(root, 'src-tauri', 'tauri.conf.json');
const cargoManifestPath = join(root, 'src-tauri', 'Cargo.toml');
const cargoLockPath = join(root, 'src-tauri', 'Cargo.lock');

const [packageContents, tauriConfigContents, cargoManifest, cargoLock] = await Promise.all([
  readFile(packagePath, 'utf8'),
  readFile(tauriConfigPath, 'utf8'),
  readFile(cargoManifestPath, 'utf8'),
  readFile(cargoLockPath, 'utf8'),
]);

const packageJson = JSON.parse(packageContents);
const tauriConfig = JSON.parse(tauriConfigContents);
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const currentVersion = packageJson.version;
const versionParts = semver.exec(currentVersion);
if (!versionParts) {
  throw new Error(`Cannot auto-bump non-stable semantic version: ${currentVersion}`);
}

for (const [source, version] of [
  ['Tauri config', tauriConfig.version],
  ['Cargo manifest', /^version = "([^"]+)"$/m.exec(cargoManifest)?.[1]],
]) {
  if (version !== currentVersion) {
    throw new Error(`${source} version ${version ?? '(missing)'} does not match package version ${currentVersion}`);
  }
}

const lockPackagePattern =
  /(\[\[package\]\]\r?\nname = "cadence-studio"\r?\nversion = ")([^"]+)(")/g;
const lockPackages = [...cargoLock.matchAll(lockPackagePattern)];
if (lockPackages.length !== 1 || lockPackages[0][2] !== currentVersion) {
  throw new Error('Cargo.lock does not contain exactly one cadence-studio package at the current version');
}

const patch = Number(versionParts[3]);
if (!Number.isSafeInteger(patch + 1)) {
  throw new Error(`Cannot increment patch version: ${currentVersion}`);
}
const nextVersion = `${versionParts[1]}.${versionParts[2]}.${patch + 1}`;
packageJson.version = nextVersion;
tauriConfig.version = nextVersion;

const updatedCargoManifest = cargoManifest.replace(
  /^version = "[^"]+"$/m,
  `version = "${nextVersion}"`,
);
const updatedCargoLock = cargoLock.replace(
  lockPackagePattern,
  (_match, prefix, _version, suffix) => `${prefix}${nextVersion}${suffix}`,
);

await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
await writeFile(tauriConfigPath, `${JSON.stringify(tauriConfig, null, 2)}\n`);
await writeFile(cargoManifestPath, updatedCargoManifest);
await writeFile(cargoLockPath, updatedCargoLock);
console.log(`Bumped Cadence Studio ${currentVersion} -> ${nextVersion}`);
