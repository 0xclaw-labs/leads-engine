import React from "react";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CrmEntryState } from "@/components/eco-nav/CrmShell";
import { InlineAuthForm } from "@/components/eco-nav/InlineAuthForm";
import { attemptSilentSso, resolveCrmSessionEntry } from "@/lib/eco-nav/session-entry";
import {
  OTP_INPUT_MAX_LENGTH,
  RESEND_COOLDOWN_SECONDS,
  confirmPasswordReset,
  isValidAuthEmail,
  mapInlineAuthError,
  sanitizeOtpInput,
  signInWithPassword,
  startEmailCode,
  verifyEmailCode,
} from "@/lib/inline-auth";
import { buildLeadsReturnUrl, buildPortalLoginUrl, shouldAttemptSilentSso } from "@/lib/sso-entry";

const SCOPES = [
  { tenant_id: "tenant-a", display_name: "甲门店" },
  { tenant_id: "tenant-b", display_name: "乙门店" },
];

describe("跨产品静默 SSO（Silent Cross-Product SSO）", () => {
  it("URL 含 logged_out=1 或 sso_error= 时禁止自动静默 SSO，其余场景允许", () => {
    expect(shouldAttemptSilentSso("")).toBe(true);
    expect(shouldAttemptSilentSso("?tab=mine")).toBe(true);
    expect(shouldAttemptSilentSso("?logged_out=0")).toBe(true);
    expect(shouldAttemptSilentSso("?logged_out=1")).toBe(false);
    expect(shouldAttemptSilentSso("?tab=mine&logged_out=1")).toBe(false);
    expect(shouldAttemptSilentSso("?sso_error=failed")).toBe(false);
    expect(shouldAttemptSilentSso("?sso_error=")).toBe(false);
    expect(shouldAttemptSilentSso("?sso_error=membership_required")).toBe(false);
    expect(buildLeadsReturnUrl("https://leads.modelxing.com/leads?logged_out=1&tab=mine")).toBe(
      "https://leads.modelxing.com/leads?tab=mine",
    );
  });

  it("初次 401 且允许静默 SSO：POST /api/auth/sso/silent (same-origin) 成功后立即重入工作台（0 点击 0 跳转）", async () => {
    let authed = false;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/auth/sso/silent") {
        expect(init?.method).toBe("POST");
        expect(init?.credentials).toBe("same-origin");
        authed = true;
        return Response.json({ authenticated: true });
      }
      if (path === "/api/session/memberships") {
        if (!authed) return Response.json({ error: "unauthenticated" }, { status: 401 });
        return Response.json({ items: [SCOPES[0]] });
      }
      if (path === "/api/whoami") {
        return Response.json({ tenant_id: "tenant-a", email: "alice@company.com" });
      }
      throw new Error(`unexpected request: ${path}`);
    });

    const result = await resolveCrmSessionEntry(null, fetchMock as typeof fetch, { allowSilentSso: true });
    expect(result.kind).toBe("ready");
    if (result.kind === "ready") {
      expect(result.session.email).toBe("alice@company.com");
      expect(result.session.memoryTenantId).toBe("tenant-a");
    }
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual([
      "/api/session/memberships",
      "/api/auth/sso/silent",
      "/api/session/memberships",
      "/api/whoami",
    ]);
  });

  it("静默 SSO 返回 authenticated:false + reason:membership_required 时转为 no_scope", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = String(input);
      if (path === "/api/session/memberships") {
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      }
      if (path === "/api/auth/sso/silent") {
        return Response.json({ authenticated: false, reason: "membership_required" });
      }
      throw new Error(`unexpected request: ${path}`);
    });

    const result = await resolveCrmSessionEntry(null, fetchMock as typeof fetch, { allowSilentSso: true });
    expect(result).toEqual({ kind: "failed", failure: "no_scope" });
  });

  it("静默 SSO 404 / 网络异常 / 未认证均静默降级为 unauthenticated，不阻塞页内登录", async () => {
    const notFoundFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "/api/session/memberships") {
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      }
      return new Response("Not Found", { status: 404 });
    });
    expect(
      await resolveCrmSessionEntry(null, notFoundFetch as typeof fetch, { allowSilentSso: true }),
    ).toEqual({ kind: "failed", failure: "unauthenticated" });

    const networkErrFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "/api/session/memberships") {
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      }
      throw new TypeError("Failed to fetch");
    });
    expect(
      await resolveCrmSessionEntry(null, networkErrFetch as typeof fetch, { allowSilentSso: true }),
    ).toEqual({ kind: "failed", failure: "unauthenticated" });

    const silentFalse = vi.fn(async () => Response.json({ authenticated: false }));
    expect(await attemptSilentSso(silentFalse as typeof fetch)).toEqual({ kind: "none" });
  });

  it("allowSilentSso=false 时不调用 /api/auth/sso/silent；静默返回 true 但复查仍 401 时不无限循环", async () => {
    const noSilentFetch = vi.fn(async () => Response.json({ error: "unauthenticated" }, { status: 401 }));
    expect(
      await resolveCrmSessionEntry(null, noSilentFetch as typeof fetch, { allowSilentSso: false }),
    ).toEqual({ kind: "failed", failure: "unauthenticated" });
    expect(noSilentFetch).toHaveBeenCalledTimes(1);

    const loopGuardFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === "/api/auth/sso/silent") {
        return Response.json({ authenticated: true });
      }
      return Response.json({ error: "unauthenticated" }, { status: 401 });
    });
    expect(
      await resolveCrmSessionEntry(null, loopGuardFetch as typeof fetch, { allowSilentSso: true }),
    ).toEqual({ kind: "failed", failure: "unauthenticated" });
    expect(loopGuardFetch).toHaveBeenCalledTimes(3);
  });
});

describe("页内登录 / 注册 / 重置密码客户端与粘贴安全 OTP", () => {
  it("粘贴安全 6 位 OTP：剥离空白/连字符/非数字并截断为 6 位，输入框 maxLength 为 12", () => {
    expect(OTP_INPUT_MAX_LENGTH).toBe(12);
    expect(RESEND_COOLDOWN_SECONDS).toBe(60);
    expect(sanitizeOtpInput(" 123 456 ")).toBe("123456");
    expect(sanitizeOtpInput("123-456")).toBe("123456");
    expect(sanitizeOtpInput("验证码：987654321")).toBe("987654");
    expect(sanitizeOtpInput("ab12cd")).toBe("12");
    expect(isValidAuthEmail("alice@company.com")).toBe(true);
    expect(isValidAuthEmail("not-an-email")).toBe(false);
  });

  it("所有认证请求均走同源端点并携带 credentials: same-origin（challenge 404 时静默省略）", async () => {
    const calls: Array<{ url: string; method?: string; credentials?: RequestCredentials; body: unknown }> = [];
    const okFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/challenge") {
        return new Response("Not Found", { status: 404 });
      }
      calls.push({
        url,
        method: init?.method,
        credentials: init?.credentials,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return Response.json({ ok: true });
    });

    expect(await startEmailCode("  alice@company.com ", undefined, okFetch as typeof fetch)).toEqual({ ok: true });
    expect(await verifyEmailCode("alice@company.com", " 123 456 ", okFetch as typeof fetch)).toEqual({ ok: true });
    expect(await signInWithPassword("alice@company.com", "Secret123!", okFetch as typeof fetch)).toEqual({ ok: true });
    expect(
      await startEmailCode("alice@company.com", { purpose: "password_reset" }, okFetch as typeof fetch),
    ).toEqual({ ok: true });
    expect(
      await confirmPasswordReset("alice@company.com", "654-321", "NewSecret123!", okFetch as typeof fetch),
    ).toEqual({ ok: true });

    expect(calls).toEqual([
      {
        url: "/api/auth/email/code/start",
        method: "POST",
        credentials: "same-origin",
        body: { email: "alice@company.com" },
      },
      {
        url: "/api/auth/email/code/verify",
        method: "POST",
        credentials: "same-origin",
        body: { email: "alice@company.com", code: "123456" },
      },
      {
        url: "/api/auth/password",
        method: "POST",
        credentials: "same-origin",
        body: { email: "alice@company.com", password: "Secret123!" },
      },
      {
        url: "/api/auth/email/code/start",
        method: "POST",
        credentials: "same-origin",
        body: { email: "alice@company.com", purpose: "password_reset" },
      },
      {
        url: "/api/auth/password/reset/confirm",
        method: "POST",
        credentials: "same-origin",
        body: { email: "alice@company.com", code: "654321", password: "NewSecret123!" },
      },
    ]);
  });

  it("中文错误映射与可执行恢复动作：绝不泄露机器错误码或 HTTP 状态码", () => {
    const badCreds = mapInlineAuthError("password", 401, { error: "invalid_credentials" });
    expect(badCreds.message).toContain("邮箱或密码不正确");
    expect(badCreds.recovery).toEqual({ kind: "switch_otp", label: "改用邮箱验证码登录" });

    const expired = mapInlineAuthError("otp_verify", 410, { error: "email_code_expired" });
    expect(expired.message).toContain("验证码已过期");
    expect(expired.recovery?.kind).toBe("resend_code");

    const otpDisabled = mapInlineAuthError("otp_start", 403, { error: "otp_not_allowed" });
    expect(otpDisabled.message).toContain("改用密码登录");
    expect(otpDisabled.recovery?.kind).toBe("switch_password");

    const disabled = mapInlineAuthError("password", 403, { error: "user_disabled" });
    expect(disabled.message).toContain("已停用");
    expect(disabled.recovery?.kind).toBe("portal");

    const rateLimited = mapInlineAuthError("otp_start", 429, { error: "rate_limited" });
    expect(rateLimited.message).toContain("操作过于频繁");

    const offline = mapInlineAuthError("password", 0, null);
    expect(offline.message).toContain("检查网络");

    const challengeRequired = mapInlineAuthError("otp_start", 400, { error: "challenge_required" });
    expect(challengeRequired.message).toContain("安全核验");

    const challengeInvalid = mapInlineAuthError("password", 400, { error: "challenge_invalid" });
    expect(challengeInvalid.message).toContain("安全核验");

    const challengeReplayed = mapInlineAuthError("otp_start", 400, { error: "challenge_replayed" });
    expect(challengeReplayed.message).toContain("安全核验");

    const challengeUnavailable = mapInlineAuthError("password", 503, { error: "challenge_unavailable" });
    expect(challengeUnavailable.message).toContain("安全核验");

    for (const item of [
      badCreds,
      expired,
      otpDisabled,
      disabled,
      rateLimited,
      offline,
      challengeRequired,
      challengeInvalid,
      challengeReplayed,
      challengeUnavailable,
    ]) {
      expect(item.message).not.toMatch(/HTTP|\b401\b|\b403\b|\b429\b|\b500\b|\b503\b|invalid_|email_code_|challenge_/i);
    }
  });

  it("实时 ALTCHA challenge：startEmailCode / signInWithPassword / confirmPasswordReset 均求解并附带合法 challenge 载荷", async () => {
    const makeChallenge = (salt: string, secretNumber: number, signature: string) => ({
      algorithm: "SHA-256",
      salt,
      challenge: createHash("sha256").update(`${salt}${secretNumber}`).digest("hex"),
      maxnumber: 200,
      signature,
      tier: 0,
      expiresAt: new Date(Date.now() + 180_000).toISOString(),
    });

    const issued = [
      makeChallenge("salt-otp:", 17, "sig-otp"),
      makeChallenge("salt-pw-1:", 42, "sig-pw-1"),
      makeChallenge("salt-pw-2:", 88, "sig-pw-2"),
      makeChallenge("salt-reset:", 9, "sig-reset"),
    ];
    let challengeIndex = 0;
    let passwordAttempts = 0;
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];

    const liveFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/challenge") {
        expect(init?.method).toBe("GET");
        const ch = issued[challengeIndex++];
        return Response.json(ch);
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      posted.push({ url, body });
      if (url === "/api/auth/password" && passwordAttempts++ === 0) {
        return Response.json({ error: "challenge_replayed" }, { status: 400 });
      }
      return Response.json({ ok: true });
    });

    expect(await startEmailCode("alice@company.com", undefined, liveFetch as typeof fetch)).toEqual({ ok: true });
    expect(await signInWithPassword("alice@company.com", "Secret123!", liveFetch as typeof fetch)).toEqual({
      ok: true,
    });
    expect(
      await confirmPasswordReset("alice@company.com", "123456", "NewSecret123!", liveFetch as typeof fetch),
    ).toEqual({ ok: true });

    expect(posted).toHaveLength(4);
    expect(posted.map((p) => p.url)).toEqual([
      "/api/auth/email/code/start",
      "/api/auth/password",
      "/api/auth/password",
      "/api/auth/password/reset/confirm",
    ]);

    const expectedSolutions = [
      { salt: "salt-otp:", number: 17, signature: "sig-otp" },
      { salt: "salt-pw-1:", number: 42, signature: "sig-pw-1" },
      { salt: "salt-pw-2:", number: 88, signature: "sig-pw-2" },
      { salt: "salt-reset:", number: 9, signature: "sig-reset" },
    ];
    posted.forEach((entry, idx) => {
      expect(typeof entry.body.challenge).toBe("string");
      const decoded = JSON.parse(
        Buffer.from(String(entry.body.challenge), "base64").toString("utf8"),
      ) as {
        algorithm: string;
        challenge: string;
        number: number;
        salt: string;
        signature: string;
      };
      expect(decoded.algorithm).toBe("SHA-256");
      expect(decoded.salt).toBe(expectedSolutions[idx].salt);
      expect(decoded.number).toBe(expectedSolutions[idx].number);
      expect(decoded.signature).toBe(expectedSolutions[idx].signature);
      expect(decoded.challenge).toBe(
        createHash("sha256").update(`${decoded.salt}${decoded.number}`).digest("hex"),
      );
    });
  });
});

describe("CrmEntryState 与 InlineAuthForm 零跳转渲染", () => {
  it("未登录默认渲染分段标签（邮箱验证码 / 密码登录）并保留次级统一门户入口", () => {
    const returnUrl = "https://leads.modelxing.com/leads";
    const html = renderToStaticMarkup(
      <CrmEntryState failure="unauthenticated" returnUrl={returnUrl} onRetry={() => undefined} />,
    );
    expect(html).toContain('data-testid="crm-inline-auth"');
    expect(html).toContain('data-testid="crm-auth-mode-tabs"');
    expect(html).toContain("邮箱验证码");
    expect(html).toContain("密码登录");
    expect(html).toContain('data-testid="crm-auth-tab-otp"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("发送验证码");
    expect(html).toContain('data-testid="crm-sso-login"');
    expect(html).toContain("通过 modelxing.com 统一账号登录");
    const expectedHref = buildPortalLoginUrl({ next: returnUrl });
    expect(html).toContain(expectedHref.replace(/&/g, "&amp;"));
    expect(html).toContain("重试");
  });

  it("密码登录视图保留共享邮箱、密码显隐开关与忘记密码入口", () => {
    const html = renderToStaticMarkup(
      <InlineAuthForm
        loginUrl={buildPortalLoginUrl()}
        initialView="password"
        initialEmail="sales@company.com"
        onSuccess={() => undefined}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain('value="sales@company.com"');
    expect(html).toContain('data-testid="crm-auth-password-input"');
    expect(html).toContain('data-testid="crm-auth-toggle-password"');
    expect(html).toContain('aria-label="显示密码"');
    expect(html).toContain('data-testid="crm-auth-forgot-password"');
    expect(html).toContain("忘记密码？");
    expect(html).toContain("登录并进入工作台");
  });

  it("忘记密码视图支持页内重置并保留共享邮箱与返回登录按钮", () => {
    const html = renderToStaticMarkup(
      <InlineAuthForm
        loginUrl={buildPortalLoginUrl()}
        initialView="reset"
        initialEmail="sales@company.com"
        onSuccess={() => undefined}
        onRetry={() => undefined}
      />,
    );
    expect(html).toContain('data-testid="crm-auth-reset-view"');
    expect(html).toContain('data-testid="crm-auth-reset-back"');
    expect(html).toContain("返回登录");
    expect(html).toContain("重置登录密码");
    expect(html).toContain('value="sales@company.com"');
    expect(html).toContain("发送重置验证码");
  });

  it("CrmShell 接线静默 SSO 与零跳转页内认证表单", () => {
    const shell = readFileSync("src/components/eco-nav/CrmShell.tsx", "utf8");
    expect(shell).toContain("shouldAttemptSilentSso");
    expect(shell).toContain("allowSilentSso");
    expect(shell).toContain("InlineAuthForm");
    expect(shell).toContain("onSuccess={onRetry}");

    const form = readFileSync("src/components/eco-nav/InlineAuthForm.tsx", "utf8");
    expect(form).toContain("prewarmAuthChallenge");
    expect(form).toContain("onFocus");
  });
});
