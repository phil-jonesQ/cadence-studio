import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packagePath = join(root, 'package.json');
const tauriConfigPath = join(root, 'src-tauri', 'tauri.conf.json');
const cargoManifestPath = join(root, 'src-tauri', 'Cargo.toml');
const cargoLockPath = join(root, 'src-tauri', 'Cargo.lock');
const bundleDirectories = [
  join(root, 'src-tauri', 'target', 'release', 'bundle', 'msi'),
  join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis'),
];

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

function compareVersions(left, right) {
  const leftParts = semver.exec(left);
  const rightParts = semver.exec(right);
  for (let index = 1; index <= 3; index++) {
    const difference = Number(leftParts[index]) - Number(rightParts[index]);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

let highestVersion = currentVersion;
const installerNamePrefix = `${tauriConfig.productName}_`;
const installerNamePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)_x64(?:_en-US\.msi|-setup\.exe)$/;
for (const directory of bundleDirectories) {
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') continue;
    throw error;
  }

  for (const name of names) {
    if (!name.startsWith(installerNamePrefix)) continue;
    const artifactVersion = installerNamePattern.exec(name.slice(installerNamePrefix.length));
    if (!artifactVersion) continue;

    const version = artifactVersion.slice(1, 4).join('.');
    if (compareVersions(version, highestVersion) > 0) highestVersion = version;
  }
}

const highestVersionParts = semver.exec(highestVersion);
const patch = Number(highestVersionParts[3]);
if (!Number.isSafeInteger(patch + 1)) {
  throw new Error(`Cannot increment patch version: ${highestVersion}`);
}
const nextVersion = `${highestVersionParts[1]}.${highestVersionParts[2]}.${patch + 1}`;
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
console.log(
  `Bumped Cadence Studio ${currentVersion} -> ${nextVersion} (highest recorded version: ${highestVersion})`,
);
