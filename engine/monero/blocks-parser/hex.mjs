const HEX = "0123456789abcdef";
export const toHex = (bytes) => {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
  return out;
};
