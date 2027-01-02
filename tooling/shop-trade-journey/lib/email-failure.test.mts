import assert from "node:assert/strict";
import { test } from "node:test";
import { emailFailure } from "./email-failure.mts";

test("the setup report names only the missing or unusable setting", () => {
  const err = new Error("set E2E_RPC_MAINNET and E2E_RPC_POLYGON to HTTPS endpoints for the two mainnets");
  assert.equal(emailFailure(err, {}), "Missing settings E2E_RPC_MAINNET and E2E_RPC_POLYGON");
  assert.equal(emailFailure(err, { polygon: "https://[::1]" }), "Missing setting E2E_RPC_MAINNET");
  assert.equal(emailFailure(err, { ethereum: "https://[::1]" }), "Missing setting E2E_RPC_POLYGON");
  assert.equal(emailFailure(err, { ethereum: "https://[::1]", polygon: "bad" }), "Check HTTPS setting E2E_RPC_POLYGON");
  assert.equal(emailFailure(new Error("the inbox also needs E2E_INBOX_HOST and E2E_INBOX_USER")), "Missing settings E2E_INBOX_HOST and E2E_INBOX_USER");
});

test("email failures use fixed reasons for checks, sign-in and the code", () => {
  for (const id of [1, 137]) {
    assert.equal(emailFailure(new Error("the email account's mainnet check failed on chain " + id)), "Mainnet check failed");
    assert.equal(emailFailure(new Error("the email account needs confirmed zero balances on chain " + id)), "Mainnet check could not confirm a zero balance");
  }
  for (const code of ["email-quote-near-limit", "email-quote-unread"])
    assert.match(emailFailure(new Error(code), undefined, "email-setup-failed"), /quote.*not claimed/);
  assert.match(emailFailure(new Error("email-sale-date"), undefined, "email-setup-failed"), /last day.*not claimed/);
  assert.equal(emailFailure(new Error("email-quote-unavailable")), "email-run-failed");
  assert.equal(emailFailure(new Error("no code came to the inbox in 120 s")), "The sign-in code did not arrive");
  assert.equal(emailFailure(new Error("the page refuses the address: thirdweb request failed: Failed to fetch")), "Could not reach the sign-in service");
});

test("private details and unexpected setting names cannot enter the report", () => {
  const privateText = "[mail address] [one-time code] [private URL] [balance] [wallet]";
  assert.equal(emailFailure(new Error("the page refuses the address: " + privateText)), "The sign-in service refused the request");
  for (const value of [privateText, new Error(privateText), new Error("the inbox also needs E2E_INBOX_USER and " + privateText),
    new Error("the inbox also needs E2E_UNKNOWN"), new Error("email-policy-violation"), { message: privateText }])
    assert.equal(emailFailure(value), "email-run-failed");
});
