import { describe, expect, it } from "vitest";
import { fromBase64Url, toBase64Url } from "../../src/security/encoding";

describe("Base64URL", () => {
  it("decodes the encoded value back to the original bytes", () => {
    for (const length of [0, 1, 2, 3, 32, 64, 65]) {
      const bytes = crypto.getRandomValues(new Uint8Array(length));

      expect(fromBase64Url(toBase64Url(bytes))).toEqual(bytes);
    }
  });

  it("rejects noncanonical encodings with nonzero unused bits, padding, plus, slash, or whitespace", () => {
    // 0xff encodes as "_w". Only the four unused low bits differ in "_x", so atob decodes both to
    // 0xff.
    expect(fromBase64Url("_w")).toEqual(new Uint8Array([0xff]));

    for (const other of ["_x", "_w==", "/w", "_ w"]) {
      expect(fromBase64Url(other)).toBeUndefined();
    }
  });
});
