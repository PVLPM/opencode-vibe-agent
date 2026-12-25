// The one release artifact, and the record that proves which bytes it is.
//
// `pack:release-package` writes the tarball once and records its SHA-256 beside
// it; every later step — the workflow, the contents check, the smoke test, the
// staging command — verifies that same file instead of packing again. A rebuilt
// tarball has a different checksum and is refused.

import { createHash } from "node:crypto";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const RELEASE_ARTIFACT_MANIFEST = "release-artifact.json";

async function sha256(filePath) {
  const contents = await readFile(filePath);
  return createHash("sha256").update(contents).digest("hex");
}

/** Parses `npm pack --json` output, which npm may precede with its own log lines. */
export function parsePackManifest(raw) {
  const jsonStart = Math.min(
    ...["{", "["].map((token) => {
      const index = raw.indexOf(token);
      return index === -1 ? Number.POSITIVE_INFINITY : index;
    }),
  );
  if (!Number.isFinite(jsonStart)) throw new Error("npm pack did not return JSON.");

  const parsed = JSON.parse(raw.slice(jsonStart));
  const manifest = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!manifest || !Array.isArray(manifest.files)) {
    throw new Error("npm pack JSON is missing its files list.");
  }
  return manifest;
}

/**
 * Records the artifact's identity. Refuses a directory that does not hold
 * exactly one tarball, so a stale artifact can never be recorded by accident.
 */
export async function writeReleaseArtifactManifest(artifactDir, tarballPath) {
  const filename = path.basename(tarballPath);

  const tarballs = (await readdir(artifactDir)).filter((file) => file.endsWith(".tgz"));
  if (tarballs.length !== 1 || tarballs[0] !== filename) {
    throw new Error(
      `Expected exactly the packed artifact ${filename} in ${artifactDir}; found ${tarballs.length} tarball(s).`,
    );
  }

  const info = await stat(tarballPath);
  const manifest = {
    version: 1,
    filename,
    size: info.size,
    sha256: await sha256(tarballPath),
  };

  await writeFile(
    path.join(artifactDir, RELEASE_ARTIFACT_MANIFEST),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  return manifest;
}

/**
 * Proves the directory still holds the recorded artifact: exactly one tarball,
 * the recorded name, the recorded size and the recorded digest.
 */
export async function verifyReleaseArtifact(inputDir) {
  const artifactDir = path.resolve(inputDir);
  const artifactStat = await stat(artifactDir);
  if (!artifactStat.isDirectory()) {
    throw new Error(`Release artifact input must be a directory: ${artifactDir}`);
  }

  const tarballs = (await readdir(artifactDir)).filter((file) => file.endsWith(".tgz")).sort();
  if (tarballs.length !== 1) {
    throw new Error(`Expected exactly one .tgz in ${artifactDir}; found ${tarballs.length}.`);
  }

  const manifestPath = path.join(artifactDir, RELEASE_ARTIFACT_MANIFEST);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (cause) {
    throw new Error(`Cannot read ${RELEASE_ARTIFACT_MANIFEST} in ${artifactDir}.`, { cause });
  }

  const keys = Object.keys(manifest).sort();
  if (keys.join(",") !== "filename,sha256,size,version" || manifest.version !== 1) {
    throw new Error(`${RELEASE_ARTIFACT_MANIFEST} has an invalid format.`);
  }

  const filename = tarballs[0];
  if (manifest.filename !== filename || path.basename(manifest.filename) !== manifest.filename) {
    throw new Error(
      `${RELEASE_ARTIFACT_MANIFEST} names ${manifest.filename}, but the artifact is ${filename}.`,
    );
  }

  if (!/^[a-f0-9]{64}$/.test(manifest.sha256)) {
    throw new Error(`${RELEASE_ARTIFACT_MANIFEST} has an invalid SHA-256 digest.`);
  }

  const tarballPath = path.join(artifactDir, filename);
  const info = await stat(tarballPath);
  if (info.size !== manifest.size) {
    throw new Error(
      `Release artifact size mismatch for ${filename}: expected ${manifest.size}, received ${info.size}.`,
    );
  }

  const actualSha256 = await sha256(tarballPath);
  if (actualSha256 !== manifest.sha256) {
    throw new Error(
      `Release artifact SHA-256 mismatch for ${filename}: expected ${manifest.sha256}, received ${actualSha256}.`,
    );
  }

  return { artifactDir, filename, sha256: actualSha256, size: info.size, tarballPath };
}
