import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const resourcesDir = join(projectRoot, 'src-tauri', 'resources');
const soundFontPath = join(resourcesDir, 'FluidR3_GM.sf2');
const sourceUrl = 'https://deb.debian.org/debian/pool/main/f/fluid-soundfont/fluid-soundfont_3.1.orig.tar.gz';
const sourceSha256 = '2621acaa1c78e4abdb24bdd163230cc577e61276936d6aa6e3180582142f0343';

try {
  await access(soundFontPath);
  console.log('FluidR3_GM.sf2 is already prepared.');
  process.exit(0);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  // Download and prepare the bundled default below.
}

const temporaryDirectory = await mkdtemp(join(tmpdir(), 'cadence-fluidr3-'));
const archivePath = join(temporaryDirectory, 'fluid-soundfont.tar.gz');
const extractionDirectory = join(temporaryDirectory, 'extracted');

function runTar(args) {
  const result = spawnSync('tar', args, { encoding: 'utf8', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

try {
  console.log('Downloading the FluidR3 source archive (~135 MB)...');
  const response = await fetch(sourceUrl);
  if (!response.ok || !response.body) {
    throw new Error(`FluidR3 download failed: HTTP ${response.status}`);
  }

  const hash = createHash('sha256');
  const hashTransform = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body),
    hashTransform,
    createWriteStream(archivePath, { flags: 'wx' }),
  );
  const actualSha256 = hash.digest('hex');
  if (actualSha256 !== sourceSha256) {
    throw new Error(`FluidR3 archive checksum mismatch: expected ${sourceSha256}, got ${actualSha256}`);
  }

  const entries = runTar(['-tzf', archivePath])
    .split(/\r?\n/)
    .filter((entry) => entry.endsWith('/FluidR3_GM.sf2') || entry === 'FluidR3_GM.sf2');
  if (entries.length !== 1) {
    throw new Error(`Expected one FluidR3_GM.sf2 in the verified archive; found ${entries.length}`);
  }
  const soundFontEntry = entries[0];
  if (isAbsolute(soundFontEntry) || soundFontEntry.split(/[\\/]/).includes('..')) {
    throw new Error('The FluidR3 archive contains an unsafe SoundFont path');
  }

  await mkdir(extractionDirectory);
  runTar(['-xzf', archivePath, '-C', extractionDirectory, soundFontEntry]);
  const extractedSoundFont = resolve(extractionDirectory, soundFontEntry);
  if (!extractedSoundFont.startsWith(`${resolve(extractionDirectory)}${sep}`)) {
    throw new Error('The extracted SoundFont path is outside the temporary directory');
  }
  const extractedStat = await stat(extractedSoundFont);
  if (!extractedStat.isFile() || extractedStat.size < 100 * 1024 * 1024) {
    throw new Error(`Unexpected FluidR3_GM.sf2 size: ${extractedStat.size} bytes`);
  }

  await mkdir(resourcesDir, { recursive: true });
  const temporarySoundFont = `${soundFontPath}.tmp`;
  await copyFile(extractedSoundFont, temporarySoundFont);
  await rename(temporarySoundFont, soundFontPath);
  console.log('Prepared src-tauri/resources/FluidR3_GM.sf2.');
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
