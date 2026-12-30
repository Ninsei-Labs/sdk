// Verify that every vendored deployment manifest carries a detached OpenPGP signature by the Ninsei Labs release
// signing subkey. The private key stays offline on the hardware token; the SDK only imports the public key and
// checks the exact bytes. The one pre-signing record is accepted only while its content hash is unchanged; any
// edit or new manifest needs a valid .asc signature beside it.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

export const EXPECTED_PRIMARY = "4D24EF9E532B003FA2068AFCCE0C637FE3AEF375";
export const EXPECTED_SUBKEY = "1AF56ADEB1FE01A3772D1ED3E73A48C75B9D6AC4";
export const RELEASE_KEY_RELATIVE = "deployments/release-key.asc";
export const MANIFESTS_RELATIVE = "deployments/evm";

// The Arbitrum Sepolia manifest that predates the signing rule, pinned by the SHA-256 of its LF-normalized content.
// It stays accepted unsigned only while no byte changes; sign it and remove this entry once the hardware token is used.
export const LEGACY_UNSIGNED_SHA256 = Object.freeze([
  "3c5a2b957547ae001b6ae806f806ea513d8101f2a710b7b1c81d8cb125366d3b",
]);

export function manifestSha256(file) {
  const normalized = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

export function gpgPath(value) {
  if (process.platform !== "win32" || typeof value !== "string") return value;
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(value);
  if (!match) return value;
  return "/" + match[1].toLowerCase() + "/" + match[2].replace(/\\/g, "/");
}

function gpg(home, args) {
  return spawnSync("gpg", ["--homedir", gpgPath(home), "--batch", "--no-tty", "--yes", ...args.map(gpgPath)], {
    encoding: "utf8",
  });
}

export function parseKeyList(text) {
  const keys = [];
  let current = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const fields = line.split(":");
    if (fields[0] === "pub" || fields[0] === "sub") {
      current = { kind: fields[0], caps: fields[11] || "", fingerprint: "" };
      keys.push(current);
    } else if (fields[0] === "fpr" && current && !current.fingerprint) {
      current.fingerprint = String(fields[9] || "").toUpperCase();
    }
  }
  return keys;
}

export function inspectReleaseKey(home, keyPath, expectedPrimary = EXPECTED_PRIMARY, expectedSubkey = EXPECTED_SUBKEY) {
  const problems = [];
  let text;
  try {
    text = readFileSync(keyPath, "utf8");
  } catch (error) {
    return [`cannot read ${keyPath}: ${error.message}`];
  }
  if (/-----BEGIN PGP PRIVATE KEY BLOCK-----/.test(text)) return [`${keyPath} contains a private key block`];
  if (!/-----BEGIN PGP PUBLIC KEY BLOCK-----/.test(text)) return [`${keyPath} has no armored public key block`];
  const imported = gpg(home, ["--import", keyPath]);
  if (imported.status !== 0) return [`cannot import ${keyPath}: ${(imported.stderr || "").trim().slice(0, 300)}`];
  const listed = gpg(home, ["--with-colons", "--list-keys"]);
  // List the whole keyring, not just expectedPrimary: the public key file must contain exactly the pinned primary
  // and one signing subkey, and an extra key in the same file is a shape defect.
  if (listed.status !== 0) return [`cannot list ${keyPath}: ${(listed.stderr || "").trim().slice(0, 300)}`];
  const keys = parseKeyList(listed.stdout);
  const primaries = keys.filter((key) => key.kind === "pub");
  const subkeys = keys.filter((key) => key.kind === "sub");
  if (primaries.length !== 1 || primaries[0].fingerprint !== expectedPrimary) {
    problems.push(
      `primary key fingerprint must be ${expectedPrimary}, got ${primaries.map((key) => key.fingerprint).join(", ") || "(none)"}`,
    );
  }
  if (subkeys.length !== 1 || subkeys[0].fingerprint !== expectedSubkey) {
    problems.push(
      `signing subkey fingerprint must be ${expectedSubkey}, got ${subkeys.map((key) => key.fingerprint).join(", ") || "(none)"}`,
    );
  }
  if (subkeys.length === 1 && !subkeys[0].caps.includes("s")) {
    problems.push(`subkey ${subkeys[0].fingerprint} does not have the sign capability`);
  }
  return problems;
}

export function verifyDetachedManifest(
  home,
  manifestPath,
  signaturePath = manifestPath + ".asc",
  expectedPrimary = EXPECTED_PRIMARY,
  expectedSubkey = EXPECTED_SUBKEY,
) {
  if (!existsSync(signaturePath)) return [`missing detached signature ${signaturePath}`];
  // A Windows checkout may turn the committed LF bytes into CRLF. The signature covers the committed LF bytes, so
  // verify the normalized copy rather than rejecting a correct signature for a line-ending conversion.
  const scratch = join(home, "manifest-" + process.pid + "-" + Math.random().toString(16).slice(2) + ".json");
  writeFileSync(scratch, readFileSync(manifestPath, "utf8").replace(/\r\n/g, "\n"), "utf8");
  let verified;
  try {
    verified = gpg(home, ["--status-fd=1", "--verify", signaturePath, scratch]);
  } finally {
    try {
      rmSync(scratch, { force: true });
    } catch {
      /* best effort */
    }
  }
  if (verified.status !== 0) {
    const detail = `${verified.stdout || ""}\n${verified.stderr || ""}`.trim().split(/\r?\n/).slice(-3).join(" ");
    return [`signature verification failed for ${manifestPath}: ${detail.slice(0, 300)}`];
  }
  const statusLines = String(verified.stdout || "").split(/\r?\n/);
  const valid = statusLines.find((line) => line.startsWith("[GNUPG:] VALIDSIG "));
  const good = statusLines.some((line) => line.startsWith("[GNUPG:] GOODSIG "));
  if (!valid || !good) return [`${manifestPath}: GnuPG did not report a good valid signature`];
  const fields = valid.trim().split(/\s+/);
  const signingFingerprint = String(fields[2] || "").toUpperCase();
  const primaryFingerprint = String(fields[fields.length - 1] || "").toUpperCase();
  if (primaryFingerprint !== expectedPrimary) {
    return [`${manifestPath}: signed by primary key ${primaryFingerprint || "(none)"}, expected ${expectedPrimary}`];
  }
  if (signingFingerprint !== expectedSubkey) {
    return [`${manifestPath}: signed by ${signingFingerprint || "(none)"}, expected signing subkey ${expectedSubkey}`];
  }
  return [];
}

function listManifestFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) {
      // Match the generator: archive/ and history/ are not current deployment manifests.
      if (name !== "archive" && name !== "history") listManifestFiles(file, out);
    } else if (name.endsWith(".json")) {
      out.push(file);
    }
  }
  return out;
}

export function verifyManifestSet({
  root,
  manifestsDir = join(root, "deployments"),
  keyPath = join(root, RELEASE_KEY_RELATIVE),
  expectedPrimary = EXPECTED_PRIMARY,
  expectedSubkey = EXPECTED_SUBKEY,
  legacyUnsigned = LEGACY_UNSIGNED_SHA256,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "ninsei-manifest-sig-"));
  const problems = [];
  const checked = [];
  let signed = 0;
  let legacy = 0;
  try {
    problems.push(...inspectReleaseKey(home, keyPath, expectedPrimary, expectedSubkey));
    const files = listManifestFiles(manifestsDir);
    for (const manifestPath of files) {
      const label = relative(root, manifestPath).split("\\").join("/");
      checked.push(label);
      const manifestHash = manifestSha256(manifestPath);
      const isLegacy = legacyUnsigned.includes(manifestHash);
      const signaturePath = manifestPath + ".asc";
      if (existsSync(signaturePath)) {
        const failure = verifyDetachedManifest(home, manifestPath, signaturePath, expectedPrimary, expectedSubkey);
        if (failure.length) problems.push(`${label}: ${failure.join("; ")}`);
        else {
          signed += 1;
          if (isLegacy) {
            problems.push(
              `${label}: signed manifest is still listed in LEGACY_UNSIGNED_SHA256; remove its legacy hash so a missing signature fails`,
            );
          }
        }
      } else if (isLegacy) {
        legacy += 1;
      } else {
        problems.push(`${label}: missing detached signature ${label}.asc`);
      }
    }
    if (!checked.length) problems.push(`no deployment manifests under ${manifestsDir}`);
  } finally {
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      /* Windows handle */
    }
  }
  return { checked, signed, legacy, problems };
}
