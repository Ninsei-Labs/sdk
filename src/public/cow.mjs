// THE COW PERMIT ENTRY: the EIP-2612 path for a wallet without ETH.
//
// The route provider lives in src/legs/cow.mjs; this barrel names only the permit pieces a consumer needs, so a
// front end does not reach into the provider's internals or rebuild the app-data hash itself.
export {
  COW_PERMIT_GAS_LIMIT,
  cowAppDataHash,
  cowCanonicalJson,
  cowPermitAppData,
  cowPermitHook,
  cowPermitTypedData,
  cowPermitVerdict,
  cowSignPermit,
} from "../legs/cow.mjs";

export { COW_VAULT_RELAYER, cowPermitDomainSeparator } from "../legs/cow-spec.mjs";
