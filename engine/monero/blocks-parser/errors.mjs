export class ParserError extends Error {
  constructor(code, message, offset = null) {
    super(message);
    this.name = "ParserError";
    this.code = code;
    if (offset !== null) this.offset = offset;
  }
}

export const fail = (code, message, offset = null) => {
  throw new ParserError(code, message, offset);
};
