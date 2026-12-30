#!/usr/bin/env node
// Guard for the signed deployment manifests. It verifies the pinned release key fingerprints, verifies detached
// signatures for every manifest, accepts only the one known pre-signing record by its content hash, and runs a
// breaking case against a copy of the verifier so the primary-key check cannot silently stop guarding.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EXPECTED_PRIMARY,
  EXPECTED_SUBKEY,
  gpgPath,
  inspectReleaseKey,
  parseKeyList,
  verifyDetachedManifest,
  verifyManifestSet,
} from "./manifest-signature.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const problems = [];
let passed = 0;
const check = (condition, name, detail = "") => {
  if (condition) {
    passed += 1;
    console.log("  ok    " + name);
  } else {
    problems.push(name + (detail ? ": " + detail : ""));
    console.log("  FAIL  " + name + (detail ? ": " + detail : ""));
  }
};
const gpg = (home, args) =>
  spawnSync("gpg", ["--homedir", gpgPath(home), "--batch", "--no-tty", "--yes", ...args.map(gpgPath)], {
    encoding: "utf8",
  });
const makeHome = () => mkdtempSync(join(tmpdir(), "ninsei-manifest-guard-"));
const homes = [];
const cleanup = () => {
  for (const home of homes) {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* Windows handle */
    }
  }
};

function makeSigner(label) {
  const home = makeHome();
  homes.push(home);
  const generated = gpg(home, ["--passphrase", "", "--quick-generate-key", label, "ed25519", "cert", "0"]);
  if (generated.status !== 0)
    throw new Error(`test primary key failed: ${(generated.stderr || "").trim().slice(0, 300)}`);
  const first = parseKeyList(gpg(home, ["--with-colons", "--list-keys", label]).stdout).find(
    (key) => key.kind === "pub",
  );
  if (!first) throw new Error("test primary fingerprint missing");
  const added = gpg(home, ["--passphrase", "", "--quick-add-key", first.fingerprint, "ed25519", "sign", "0"]);
  if (added.status !== 0) throw new Error(`test signing subkey failed: ${(added.stderr || "").trim().slice(0, 300)}`);
  const all = parseKeyList(gpg(home, ["--with-colons", "--list-keys", label]).stdout);
  const signing = all.find((key) => key.kind === "sub" && key.fingerprint !== first.fingerprint);
  if (!signing) throw new Error("test signing subkey missing");
  const exported = gpg(home, ["--armor", "--export", first.fingerprint]);
  if (exported.status !== 0 || !exported.stdout) throw new Error("test public key export failed");
  return { home, primary: first.fingerprint, subkey: signing.fingerprint, publicKey: exported.stdout };
}

function sign(home, subkey, file, signature) {
  const result = gpg(home, [
    "--passphrase",
    "",
    "--local-user",
    subkey + "!",
    "--detach-sign",
    "--armor",
    "--output",
    signature,
    file,
  ]);
  if (result.status !== 0) throw new Error(`test signing failed: ${(result.stderr || "").trim().slice(0, 300)}`);
}

if (spawnSync("gpg", ["--version"], { encoding: "utf8" }).status !== 0) {
  console.log("  FAIL  gpg is required for the manifest signature guard");
  process.exit(1);
}

try {
  console.log("=== 1) THE PINNED RELEASE KEY AND THE CHECKED-IN MANIFESTS ===");
  {
    const live = verifyManifestSet({ root: ROOT });
    check(
      live.problems.length === 0,
      "every checked-in manifest has a valid signature or is the pinned pre-signing record",
      live.problems.join("; "),
    );
    check(
      live.checked.length > 0 && live.signed + live.legacy === live.checked.length,
      "the manifest set has no unverified gaps",
      JSON.stringify(live),
    );
  }

  console.log("=== 2) A GOOD SIGNATURE PASSES AND TAMPERING, ANOTHER KEY OR ANOTHER SUBKEY FAILS ===");
  {
    const signer = makeSigner("Ninsei Test Signer");
    const other = makeSigner("Other Test Signer");
    const verifyHome = makeHome();
    homes.push(verifyHome);
    const keyPath = join(verifyHome, "allowed.asc");
    const otherKeyPath = join(verifyHome, "other.asc");
    writeFileSync(keyPath, signer.publicKey, "utf8");
    writeFileSync(otherKeyPath, other.publicKey, "utf8");
    const keyProblems = inspectReleaseKey(verifyHome, keyPath, signer.primary, signer.subkey);
    check(
      keyProblems.length === 0,
      "the release key inspection accepts the pinned primary and signing subkey",
      keyProblems.join("; "),
    );
    const wrongKeyHome = makeHome();
    homes.push(wrongKeyHome);
    check(
      inspectReleaseKey(wrongKeyHome, otherKeyPath, signer.primary, signer.subkey).length > 0,
      "a public key with other fingerprints is refused",
    );
    check(
      inspectReleaseKey(wrongKeyHome, join(ROOT, "deployments", "release-key.asc"), EXPECTED_PRIMARY, EXPECTED_SUBKEY)
        .length === 0,
      "deployments/release-key.asc matches the pinned Ninsei Labs fingerprints",
    );

    const manifest = join(verifyHome, "manifest.json");
    const signature = manifest + ".asc";
    writeFileSync(manifest, '{"network":"test"}\n', "utf8");
    sign(signer.home, signer.subkey, manifest, signature);
    check(
      verifyDetachedManifest(verifyHome, manifest, signature, signer.primary, signer.subkey).length === 0,
      "a signature by the allowed subkey passes",
    );
    writeFileSync(manifest, '{"network":"changed"}\n', "utf8");
    check(
      verifyDetachedManifest(verifyHome, manifest, signature, signer.primary, signer.subkey).length > 0,
      "a changed manifest byte is refused",
    );
    writeFileSync(manifest, '{"network":"test"}\n', "utf8");
    const otherSignature = manifest + ".other.asc";
    sign(other.home, other.subkey, manifest, otherSignature);
    check(
      verifyDetachedManifest(verifyHome, manifest, otherSignature, signer.primary, signer.subkey).length > 0,
      "a signature by another key is refused",
    );
    const missing = verifyDetachedManifest(
      verifyHome,
      manifest,
      manifest + ".missing.asc",
      signer.primary,
      signer.subkey,
    );
    check(missing.length > 0 && missing[0].includes("missing detached signature"), "a missing signature is refused");
    check(
      verifyDetachedManifest(verifyHome, manifest, signature, other.primary, signer.subkey).length > 0,
      "a signature checked against the wrong primary key is refused",
    );
  }

  console.log("=== 3) TOOTH: DISABLING THE PRIMARY-KEY COMPARISON ACCEPTS THE WRONG SIGNER ===");
  {
    const signer = makeSigner("Ninsei Tooth Signer");
    const other = makeSigner("Other Tooth Signer");
    const verifyHome = makeHome();
    homes.push(verifyHome);
    const signerKeyPath = join(verifyHome, "signer.asc");
    writeFileSync(signerKeyPath, signer.publicKey, "utf8");
    inspectReleaseKey(verifyHome, signerKeyPath, signer.primary, signer.subkey);
    const manifest = join(verifyHome, "manifest.json");
    const signature = manifest + ".asc";
    writeFileSync(manifest, '{"network":"tooth"}\n', "utf8");
    sign(signer.home, signer.subkey, manifest, signature);
    const source = readFileSync(join(ROOT, "tools", "manifest-signature.mjs"), "utf8");
    const mutantSource = source.replace("if (primaryFingerprint !== expectedPrimary) {", "if (false) {");
    if (mutantSource === source) throw new Error("the mutation anchor was not found");
    const mutantPath = join(verifyHome, "manifest-signature.mutant.mjs");
    writeFileSync(mutantPath, mutantSource, "utf8");
    const mutant = await import(pathToFileURL(mutantPath).href + "?run=" + Date.now());
    const real = verifyDetachedManifest(verifyHome, manifest, signature, other.primary, signer.subkey);
    const broken = mutant.verifyDetachedManifest(verifyHome, manifest, signature, other.primary, signer.subkey);
    check(real.length > 0, "the real verifier refuses the wrong primary key", real.join("; "));
    check(broken.length === 0, "the mutant accepts the wrong primary key, so the guard reddens");
  }
} catch (error) {
  problems.push("guard threw: " + (error && error.message ? error.message : String(error)));
} finally {
  cleanup();
}

console.log("");
console.log(problems.length ? `FAILED: ${problems.length}` : "manifest signatures: passed");
if (problems.length) {
  for (const problem of problems) console.log("  FAIL  " + problem);
  process.exit(1);
}
console.log(`  ok    ${passed} manifest signature checks passed`);
