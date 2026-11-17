import { test } from "node:test";
import assert from "node:assert/strict";
import { AppError } from "../lib/errors";
import { acessoRevogado } from "./gmailAuth";

const doGoogle = (status: number, details: unknown) =>
  new AppError({
    statusCode: 502,
    code: "GMAIL_TOKEN_ERROR",
    message: `Falha ao obter token do Google (HTTP ${status}).`,
    details,
  });

test("invalid_grant vira 401 de reconectar", () => {
  const r = acessoRevogado(
    "fulana@contas.com.br",
    doGoogle(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }),
  );
  assert.ok(r);
  assert.equal(r.statusCode, 401);
  assert.equal(r.code, "GMAIL_NOT_AUTHORIZED");
  assert.match(r.message, /expired or revoked/);
});

test("reautenticacao do Workspace (invalid_rapt) tambem", () => {
  const r = acessoRevogado(
    "fulana@contas.com.br",
    doGoogle(400, { error: "invalid_grant", error_subtype: "invalid_rapt" }),
  );
  assert.equal(r?.code, "GMAIL_NOT_AUTHORIZED");
});

test("outro erro do Google segue como estava", () => {
  assert.equal(acessoRevogado("x", doGoogle(500, { error: "internal_failure" })), null);
  assert.equal(acessoRevogado("x", doGoogle(400, { error: "invalid_client" })), null);
  assert.equal(acessoRevogado("x", doGoogle(502, { raw: "<html>" })), null);
  assert.equal(acessoRevogado("x", new Error("rede")), null);
});
