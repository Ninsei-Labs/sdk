export class ParserError extends Error {
  constructor(code, message, offset = null, meta = null) {
    super(message);
    this.name = "ParserError";
    this.code = code;
    if (offset !== null) this.offset = offset;
    if (meta && typeof meta === "object") Object.assign(this, meta);
  }
}

export const fail = (code, message, offset = null, meta = null) => {
  throw new ParserError(code, message, offset, meta);
};
