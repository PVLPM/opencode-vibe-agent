// Reviews what is actually inside the release tarball.
//
// The expected entry list is derived from the source tree, so this cannot go
// stale: every runtime file must be present, and nothing else may be. The
// tarball's own package.json is read back and compared with the working copy, so
// a stale artifact is caught rather than staged.

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { verifyReleaseArtifact } from "./lib/release-artifact.mjs";
import { listTarball } from "./lib/tarball.mjs";

const root = path.resolve(import.meta.dirname, "..");
const artifact = await verifyReleaseArtifact(process.argv[2] ?? "package-artifacts");

/**
 * Every shipped file with one extension under a directory, as an archive path. The runtime is the
 * typescript sources, the plain-JavaScript bridge Vibe spawns directly, and the Psychoscript GUI
 * plugin folder the desktop app loads (`plugin.toml` and the window half it names); the skill is
 * the markdown it loads.
 */
async function shippedFiles(extension, directory, prefix) {
  const found = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    const archivePath = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await shippedFiles(extension, full, archivePath)));
    else if (entry.isFile() && entry.name.endsWith(extension)) found.push(archivePath);
  }
  return found;
}

const runtimeFiles = async () => [
  ...(await shippedFiles(".ts", path.join(root, "src"), "package/src")),
  ...(await shippedFiles(".mjs", path.join(root, "src"), "package/src")),
  ...(await shippedFiles(".js", path.join(root, "src"), "package/src")),
  ...(await shippedFiles(".toml", path.join(root, "src"), "package/src")),
];
const skillFiles = () => shippedFiles(".md", path.join(root, "skills"), "package/skills");

const shippedDocs = ["ARCHITECTURE", "CONFIGURATION", "DEVELOPMENT", "TROUBLESHOOTING", "USAGE"].map(
  (name) => `package/docs/${name}.md`,
);
const rootFiles = [
  "package/package.json",
  "package/README.md",
  "package/LICENSE",
  "package/NOTICE",
  "package/CONTRIBUTING.md",
  "package/CHANGELOG.md",
  ...shippedDocs,
];
const expected = new Set([...rootFiles, ...(await runtimeFiles()), ...(await skillFiles())]);

const entries = listTarball(artifact.tarballPath);
const present = new Set(entries.filter((entry) => entry.type === "file").map((entry) => entry.path));

const failures = [];
const missing = [...expected].filter((entry) => !present.has(entry)).sort();
const unexpected = [...present].filter((entry) => !expected.has(entry)).sort();
if (missing.length > 0) failures.push(`missing from the tarball: ${missing.join(", ")}`);
if (unexpected.length > 0) failures.push(`unexpected in the tarball: ${unexpected.join(", ")}`);

// A second, independent guard: the classes of file that must never ship, even if
// someone later widens `files`.
const forbidden = [
  { label: "tests", test: (entry) => entry.startsWith("package/test/") },
  { label: "internal docs", test: (entry) => entry.startsWith("package/docs/") && !shippedDocs.includes(entry) },
  { label: "proof-of-concept scripts", test: (entry) => entry.startsWith("package/poc/") },
  { label: "release scripts", test: (entry) => entry.startsWith("package/scripts/") },
  { label: "workflows", test: (entry) => entry.startsWith("package/.github/") },
  { label: "dependencies", test: (entry) => entry.includes("node_modules/") },
  { label: "environment files", test: (entry) => path.basename(entry).startsWith(".env") },
  { label: "logs", test: (entry) => entry.endsWith(".log") },
  { label: "archives", test: (entry) => entry.endsWith(".tgz") || entry.endsWith(".zip") },
  { label: "lockfiles", test: (entry) => path.basename(entry) === "bun.lock" },
  { label: "tsconfig", test: (entry) => path.basename(entry) === "tsconfig.json" },
];
for (const { label, test } of forbidden) {
  const hit = [...present].filter(test).sort();
  if (hit.length > 0) failures.push(`${label} must not ship: ${hit.join(", ")}`);
}

// The Windows containment path is TypeScript over bun:ffi, so the file has to be
// in the tarball; the import smoke test additionally proves it resolves.
if (!present.has("package/src/runtime/job.ts")) {
  failures.push("package/src/runtime/job.ts is missing: Windows containment would not ship.");
}

const packed = entries.find((entry) => entry.path === "package/package.json");
if (!packed) {
  failures.push("package/package.json is missing from the tarball.");
} else {
  const source = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
  const shipped = JSON.parse(packed.read().toString("utf8"));
  for (const field of ["name", "version", "license", "exports", "files", "dependencies", "description"]) {
    const left = JSON.stringify(source[field]);
    const right = JSON.stringify(shipped[field]);
    if (left !== right) failures.push(`packed ${field} is ${right}, but the working copy says ${left}`);
  }
  if (shipped.private === true) failures.push("the packed package.json is private.");
  // npm keeps `scripts` and `devDependencies` in the published manifest, which is
  // harmless: a consumer installs neither. A lifecycle hook would run on someone
  // else's machine, so none may exist.
  const lifecycle = [
    "preinstall",
    "install",
    "postinstall",
    "prepack",
    "prepare",
    "prepublishOnly",
    "postpack",
  ];
  for (const script of lifecycle) {
    if (shipped.scripts?.[script] !== undefined) {
      failures.push(`the packed package.json runs a lifecycle script: ${script}`);
    }
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`package-contents: ${failure}`);
  process.exit(1);
}

const bytes = entries.reduce((total, entry) => total + entry.size, 0);
console.log(
  `package-contents: ${present.size} files (${bytes} bytes unpacked) — ${artifact.filename}`,
);
for (const entry of [...present].sort()) console.log(`  ${entry}`);
