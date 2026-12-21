// RECOVERY FROM FILE: the engine parses and checks the file; this module returns the SDK contract shape.
//
// The file arrives from the interface as a string or `{ contents }`; the SDK knows nothing about file inputs or
// buffers.
//
// THE RESTORE HEIGHT COMES FROM THE FILE, the only height source the SDK reads. A missing height is a named
// state, not a refusal, because the person can still type one.
import * as engine from "./engine.mjs";
import { SdkError } from "./errors.mjs";

const contentsOf = (file) => {
  if (typeof file === "string") return file;
  if (file && typeof file.contents === "string") return file.contents;
  return null;
};

export function createRecovery() {
  return {
    async open(file, passphrase) {
      const contents = contentsOf(file);
      if (contents === null) throw new SdkError("bad-input", { field: "file" });
      // Parse the envelope at the boundary: `restoreFromFile` takes the object, while the file arrives as text.
      let envelope;
      try {
        envelope = JSON.parse(contents);
      } catch {
        throw new SdkError("recovery-failed", { stage: "parse" });
      }
      let restored;
      try {
        restored = await engine.restore.restoreFromFile(envelope, passphrase);
      } catch (error) {
        // Parsing, decryption and the address check live in the engine; a code goes out, not the engine's wording.
        throw new SdkError("recovery-failed", { stage: "restore" });
      }
      const payload = restored.payload || {};
      const wallet = restored.wallet || {};
      const halves = Number(payload.version) >= 3;
      return {
        address: typeof wallet.address === "string" ? wallet.address : null,
        // THERE IS NO SPEND KEY FROM THE HALVES, AND THERE CANNOT BE: in the halves scheme the second half
        // arrives from the chain once the counterparty takes the ETH. Observing - yes; disposing of funds -
        // only after the half is revealed.
        spendable: !halves,
        swapId: typeof payload.swapId === "string" ? payload.swapId : null,
      };
    },

    // WHICH HEIGHT TO SCAN FROM, AND WHERE IT CAME FROM. The lookup lives here so the page and the package use
    // one rule; the answer names its source.
    //
    // A missing height is not a refusal: with neither a file height nor an app height the answer is
    // `source: "none"` and the interface asks the person.
    async restoreHeight(request = {}) {
      const contents = contentsOf(request.file);
      if (contents === null) throw new SdkError("bad-input", { field: "file" });
      // AN EMPTY PASSPHRASE IS A VALID ONE: the file may be unencrypted on purpose.
      if (typeof request.passphrase !== "string") {
        throw new SdkError("bad-input", { field: "passphrase" });
      }
      // THE ENVELOPE IS PARSED HERE: `restoreFromFile` takes the OBJECT, while the file arrives as text. Doing it
      // in one place keeps "not JSON" a named stage instead of a library message.
      let envelope;
      try {
        envelope = JSON.parse(contents);
      } catch {
        throw new SdkError("recovery-failed", { stage: "parse" });
      }
      // ONLY THE PAYLOAD IS NEEDED, NOT A RESTORED WALLET: the height and the address live in the decrypted
      // payload, while restoring a wallet would rebuild keys from the halves - work this answer does not use, and
      // work that needs the browser's crypto vendor.
      let payload;
      try {
        payload = await engine.recoveryFile.decryptFile(envelope, request.passphrase);
        engine.recoveryFile.validatePayload(payload);
      } catch {
        throw new SdkError("recovery-failed", { stage: "restore" });
      }
      const wallet = payload.moneroWallet || {};
      const address = typeof wallet.address === "string" && wallet.address ? wallet.address : null;
      const fileHeight = Number(wallet.restoreHeight) || 0;

      const height = fileHeight;
      const source = fileHeight > 0 ? "file" : "none";
      return {
        address,
        height,
        source,
        fileHeight,
        appHeight: 0,
        appAsked: false,
        // A token the interface turns into words when no height is found; null when a height was found.
        appProblem: source === "none" ? "no-height" : null,
      };
    },
  };
}
