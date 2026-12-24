import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import { GRAPHIC_TOTP_PROMPT, loadGraphicAuth, loginGraphic } from "@/lib/graphic-api";

const TOKENS = { access_token: "a1", refresh_token: "r1", user: { username: "gleb" } };

function reply(status: number, body: unknown) {
  return { ok: status < 400, status, text: async () => JSON.stringify(body) };
}

const fetchMock = vi.fn();

beforeEach(() => {
  fakeBrowser.reset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

const paths = () => fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname);

describe("loginGraphic", () => {
  it("logs in with password only when the server returns tokens", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, TOKENS));
    const status = await loginGraphic("gleb", "pw");
    expect(status.authenticated).toBe(true);
    expect(paths()).toEqual(["/api/auth/login"]);
    expect((await loadGraphicAuth())?.access_token).toBe("a1");
  });

  it("asks for the 2FA code when the password step returns a challenge", async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { status: "totp_required", challenge_token: "c1" }));
    await expect(loginGraphic("gleb", "pw")).rejects.toThrow(GRAPHIC_TOTP_PROMPT);
    expect(await loadGraphicAuth()).toBeNull();
  });

  it("exchanges the challenge and code for tokens", async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { status: "totp_required", challenge_token: "c1" }))
      .mockResolvedValueOnce(reply(200, TOKENS));
    await loginGraphic("gleb", "pw", "", " 123456 ");
    expect(paths()).toEqual(["/api/auth/login", "/api/auth/2fa/verify"]);
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1].body)).toEqual({
      challenge_token: "c1",
      code: "123456",
    });
    expect((await loadGraphicAuth())?.access_token).toBe("a1");
  });

  it("surfaces a wrong code and keeps the user logged out", async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { status: "totp_required", challenge_token: "c1" }))
      .mockResolvedValueOnce(reply(401, { detail: "Неверный код" }));
    await expect(loginGraphic("gleb", "pw", "", "000000")).rejects.toThrow("Неверный код");
    expect(await loadGraphicAuth()).toBeNull();
  });

  it("sends users without 2FA to the web app first", async () => {
    fetchMock.mockResolvedValueOnce(
      reply(200, { status: "totp_setup_required", challenge_token: "c1" }),
    );
    await expect(loginGraphic("gleb", "pw", "", "123456")).rejects.toThrow("подключите 2FA");
    expect(paths()).toEqual(["/api/auth/login"]);
  });
});
