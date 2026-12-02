import assert from "node:assert/strict";
import test from "node:test";

import { assertDianaChainId, isDianaChainId } from "./dianaNetwork.js";

test("accepts Diana's numeric and hexadecimal EVM chain IDs", () => {
  assert.equal(isDianaChainId(9800), true);
  assert.equal(isDianaChainId("9800"), true);
  assert.equal(isDianaChainId("0x2648"), true);
  assert.doesNotThrow(() => assertDianaChainId("0x2648"));
});

test("rejects other EVM chain IDs", () => {
  assert.equal(isDianaChainId(9801), false);
  assert.equal(isDianaChainId("0x2649"), false);
  assert.throws(() => assertDianaChainId(1), /expected Diana testnet/i);
});

test("rejects malformed, unsafe, and missing chain IDs", () => {
  for (const value of [
    undefined,
    null,
    "",
    " ",
    "0x",
    "0xZZ",
    "9800abc",
    9800.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.equal(isDianaChainId(value), false);
    assert.throws(() => assertDianaChainId(value));
  }
});
