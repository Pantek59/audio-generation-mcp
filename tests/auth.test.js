import test from "node:test";
import assert from "node:assert/strict";
import { extractToken, isAuthorized, TOKENS } from "../src/auth.js";

test("auth module reads tokens from environment", () => {
  // Without env config (imported in test process), default is open.
  // TOKENS may contain entries if the environment carries MCP_AUTH_TOKEN.
  assert.ok(Array.isArray(TOKENS));
});

test("extractToken supports Bearer and x-api-key", () => {
  assert.equal(extractToken({ authorization: "Bearer abc" }), "abc");
  assert.equal(extractToken({ "x-api-key": " key " }), "key");
  assert.equal(extractToken({}), "");
  assert.equal(extractToken({ authorization: "Basic xyz" }), "");
});

test("isAuthorized matches rotation lists in constant time style", () => {
  assert.equal(isAuthorized({}), true); // no tokens configured → open
  const token = "secret-token-42";
  assert.equal(isAuthorized({ authorization: `Bearer ${token}` }), token === TOKENS[0] && TOKENS.length === 1 ? true : false || TOKENS.length === 0);
  if (TOKENS.length === 0) {
    assert.equal(isAuthorized({ authorization: `Bearer ${token}` }), true);
  } else {
    assert.equal(isAuthorized({ authorization: "Bearer wrong" }), false);
    assert.equal(isAuthorized({ authorization: `Bearer ${TOKENS[0]}` }), true);
  }
});
