"use client";

import React, { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, CheckCircle2, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { prewarmAuthChallenge } from "@/lib/altcha-client";
import {
  MIN_PASSWORD_LENGTH,
  OTP_INPUT_MAX_LENGTH,
  OTP_LENGTH,
  RESEND_COOLDOWN_SECONDS,
  confirmPasswordReset,
  isValidAuthEmail,
  sanitizeOtpInput,
  signInWithPassword,
  startEmailCode,
  verifyEmailCode,
  type InlineAuthError,
  type InlineAuthRecovery,
} from "@/lib/inline-auth";

export type InlineAuthView = "otp" | "password" | "reset";

export interface InlineAuthFormProps {
  loginUrl: string;
  onSuccess: () => void;
  onRetry: () => void;
  /** 仅用于测试初始化视图或注入 stub fetch；运行时默认邮箱验证码视图与全局 fetch。 */
  initialView?: InlineAuthView;
  initialEmail?: string;
  fetchImpl?: typeof fetch;
}

export function InlineAuthForm({
  loginUrl,
  onSuccess,
  onRetry,
  initialView = "otp",
  initialEmail = "",
  fetchImpl = fetch,
}: InlineAuthFormProps) {
  const [view, setView] = useState<InlineAuthView>(initialView);
  const [email, setEmail] = useState(initialEmail);

  const [otpStep, setOtpStep] = useState<"request" | "verify">("request");
  const [otpCode, setOtpCode] = useState("");
  const [otpCooldown, setOtpCooldown] = useState(0);

  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);

  const [resetStep, setResetStep] = useState<"request" | "confirm" | "done">("request");
  const [resetCode, setResetCode] = useState("");
  const [resetPassword, setResetPassword] = useState("");
  const [resetPasswordConfirm, setResetPasswordConfirm] = useState("");
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetCooldown, setResetCooldown] = useState(0);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InlineAuthError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const authSeqRef = useRef(0);

  useEffect(() => {
    if (otpCooldown <= 0 || typeof window === "undefined") return;
    const timer = window.setInterval(() => {
      setOtpCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [otpCooldown]);

  useEffect(() => {
    if (resetCooldown <= 0 || typeof window === "undefined") return;
    const timer = window.setInterval(() => {
      setResetCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resetCooldown]);

  function switchView(next: InlineAuthView) {
    if (busy || next === view) return;
    authSeqRef.current += 1;
    if (view === "reset" && next !== "reset") {
      setResetCode("");
      setResetPassword("");
      setResetPasswordConfirm("");
      setShowResetPassword(false);
    }
    if (view === "password" && next !== "password") {
      setShowPassword(false);
    }
    setError(null);
    setNotice(null);
    setView(next);
    if (next === "reset" && resetStep === "done") {
      setResetStep("request");
    }
  }

  async function requestOtpCode(isResend = false) {
    if (busy) return;
    if (isResend && otpCooldown > 0) return;
    const trimmed = email.trim();
    if (!isValidAuthEmail(trimmed)) {
      setError({ message: "请输入有效的邮箱地址。" });
      return;
    }
    const seq = ++authSeqRef.current;
    setError(null);
    setNotice(null);
    setBusy(true);
    const result = await startEmailCode(trimmed, undefined, fetchImpl);
    if (seq !== authSeqRef.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setOtpStep("verify");
    setOtpCode("");
    setOtpCooldown(RESEND_COOLDOWN_SECONDS);
    setNotice(
      isResend
        ? `新验证码已发送至 ${trimmed}，请查收邮箱。`
        : `验证码已发送至 ${trimmed}，10 分钟内有效。`,
    );
  }

  async function handleOtpRequestSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await requestOtpCode(false);
  }

  async function handleOtpVerifySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    const cleanedCode = sanitizeOtpInput(otpCode);
    if (!isValidAuthEmail(trimmed)) {
      setError({ message: "请输入有效的邮箱地址。" });
      return;
    }
    if (cleanedCode.length !== OTP_LENGTH) {
      setError({ message: "请输入 6 位数字验证码。" });
      return;
    }
    const seq = ++authSeqRef.current;
    setError(null);
    setBusy(true);
    const result = await verifyEmailCode(trimmed, cleanedCode, fetchImpl);
    if (seq !== authSeqRef.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onSuccess();
  }

  async function handlePasswordSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    if (!isValidAuthEmail(trimmed)) {
      setError({ message: "请输入有效的邮箱地址。" });
      return;
    }
    if (!password) {
      setError({ message: "请输入登录密码。" });
      return;
    }
    const seq = ++authSeqRef.current;
    setError(null);
    setBusy(true);
    const result = await signInWithPassword(trimmed, password, fetchImpl);
    if (seq !== authSeqRef.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onSuccess();
  }

  async function requestResetCode(isResend = false) {
    if (busy) return;
    if (isResend && resetCooldown > 0) return;
    const trimmed = email.trim();
    if (!isValidAuthEmail(trimmed)) {
      setError({ message: "请输入有效的邮箱地址。" });
      return;
    }
    const seq = ++authSeqRef.current;
    setError(null);
    setNotice(null);
    setBusy(true);
    const result = await startEmailCode(trimmed, { purpose: "password_reset" }, fetchImpl);
    if (seq !== authSeqRef.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setResetStep("confirm");
    setResetCode("");
    setResetCooldown(RESEND_COOLDOWN_SECONDS);
    setNotice(
      isResend
        ? `新的重置验证码已发送至 ${trimmed}，请查收邮箱。`
        : `重置验证码已发送至 ${trimmed}，10 分钟内有效。`,
    );
  }

  async function handleResetRequestSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    await requestResetCode(false);
  }

  async function handleResetConfirmSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmed = email.trim();
    const cleanedCode = sanitizeOtpInput(resetCode);
    if (!isValidAuthEmail(trimmed)) {
      setError({ message: "请输入有效的邮箱地址。" });
      return;
    }
    if (cleanedCode.length !== OTP_LENGTH) {
      setError({ message: "请输入 6 位数字验证码。" });
      return;
    }
    if (resetPassword.length < MIN_PASSWORD_LENGTH) {
      setError({ message: "新密码至少需要 8 位字符。" });
      return;
    }
    if (resetPassword !== resetPasswordConfirm) {
      setError({ message: "两次输入的密码不一致，请重新确认。" });
      return;
    }
    const seq = ++authSeqRef.current;
    setError(null);
    setBusy(true);
    const result = await confirmPasswordReset(trimmed, cleanedCode, resetPassword, fetchImpl);
    if (seq !== authSeqRef.current) return;
    setBusy(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setResetCode("");
    setResetPassword("");
    setResetPasswordConfirm("");
    setShowResetPassword(false);
    setNotice(null);
    setResetStep("done");
  }

  function handleRecoveryAction(recovery: InlineAuthRecovery) {
    if (recovery.kind === "switch_otp") {
      switchView("otp");
      return;
    }
    if (recovery.kind === "switch_password") {
      switchView("password");
      return;
    }
    if (recovery.kind === "switch_reset") {
      switchView("reset");
      return;
    }
    if (recovery.kind === "resend_code") {
      if (view === "reset") {
        if (resetCooldown === 0) {
          void requestResetCode(true);
        } else {
          setError({ message: `请等待 ${resetCooldown} 秒后再重新获取验证码。` });
        }
      } else if (otpCooldown === 0) {
        void requestOtpCode(true);
      } else {
        setError({ message: `请等待 ${otpCooldown} 秒后再重新获取验证码。` });
      }
    }
  }

  const statusAndError = (
    <>
      {notice ? (
        <div role="status" data-testid="crm-auth-notice" className="inline-note text-sm">
          {notice}
        </div>
      ) : null}

      {error ? (
        <div
          role="alert"
          data-testid="crm-auth-error"
          className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
        >
          <p className="m-0 font-medium text-destructive">{error.message}</p>
          {error.recovery ? (
            <div className="flex flex-wrap items-center gap-3">
              {error.recovery.kind === "portal" ? (
                <a
                  href={loginUrl}
                  data-testid="crm-auth-error-recovery"
                  className="text-xs font-medium text-foreground underline underline-offset-4 hover:opacity-80"
                >
                  {error.recovery.label}
                </a>
              ) : (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={busy}
                  data-testid="crm-auth-error-recovery"
                  onClick={() => handleRecoveryAction(error.recovery!)}
                  className="h-auto p-0 text-xs font-medium text-foreground underline underline-offset-4"
                >
                  {error.recovery.label}
                </Button>
              )}
              {view === "password" && error.recovery.kind === "switch_otp" ? (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={busy}
                  data-testid="crm-auth-error-reset-link"
                  onClick={() => switchView("reset")}
                  className="h-auto p-0 text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground"
                >
                  忘记密码？
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );

  return (
    <div className="w-full max-w-md space-y-4" data-testid="crm-inline-auth">
      {view !== "reset" ? (
        <Tabs
          value={view}
          onValueChange={(next) => {
            if (next === "otp" || next === "password") switchView(next);
          }}
          className="w-full space-y-4"
        >
          <TabsList
            aria-label="登录方式"
            data-testid="crm-auth-mode-tabs"
            className="grid h-11 w-full grid-cols-2"
          >
            <TabsTrigger
              value="otp"
              disabled={busy}
              data-testid="crm-auth-tab-otp"
              className="h-9"
            >
              邮箱验证码
            </TabsTrigger>
            <TabsTrigger
              value="password"
              disabled={busy}
              data-testid="crm-auth-tab-password"
              className="h-9"
            >
              密码登录
            </TabsTrigger>
          </TabsList>

          {statusAndError}

          <TabsContent
            value="otp"
            forceMount
            className="mt-0 space-y-3 data-[state=inactive]:hidden"
          >
          {otpStep === "request" ? (
            <form onSubmit={(e) => void handleOtpRequestSubmit(e)} className="space-y-3" noValidate>
              <Input
                id="crm-auth-email"
                label="工作邮箱"
                type="email"
                autoComplete="email"
                placeholder="name@company.com"
                value={email}
                onFocus={() => prewarmAuthChallenge(fetchImpl)}
                onChange={(e) => setEmail(e.target.value)}
                disabled={busy}
                required
              />
              <p className="m-0 text-xs text-muted-foreground">
                未注册邮箱验证后将自动开通账号，验证通过即直接进入工作台。
              </p>
              <Button
                type="submit"
                size="default"
                disabled={busy}
                data-testid="crm-auth-send-otp"
                className="w-full"
              >
                {busy ? "发送中…" : "发送验证码"}
              </Button>
            </form>
          ) : (
            <form onSubmit={(e) => void handleOtpVerifySubmit(e)} className="space-y-3" noValidate>
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
                <span className="truncate text-foreground" data-testid="crm-auth-otp-email">
                  {email.trim()}
                </span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={busy}
                  data-testid="crm-auth-change-email"
                  onClick={() => {
                    setOtpStep("request");
                    setError(null);
                    setNotice(null);
                  }}
                  className="h-auto shrink-0 p-0 text-xs"
                >
                  修改邮箱
                </Button>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="crm-auth-otp">6 位验证码</Label>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    disabled={busy || otpCooldown > 0}
                    data-testid="crm-auth-resend-otp"
                    onClick={() => void requestOtpCode(true)}
                    className="h-auto p-0 text-xs tabular-nums"
                  >
                    {otpCooldown > 0 ? `${otpCooldown}s 后可重发` : "重新发送验证码"}
                  </Button>
                </div>
                <Input
                  id="crm-auth-otp"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={OTP_INPUT_MAX_LENGTH}
                  placeholder="请输入 6 位数字验证码"
                  value={otpCode}
                  onChange={(e) => setOtpCode(sanitizeOtpInput(e.target.value))}
                  disabled={busy}
                  data-numeric="true"
                  data-testid="crm-auth-otp-input"
                  className="tracking-[0.2em] tabular-nums"
                />
              </div>
              <Button
                type="submit"
                size="default"
                disabled={busy || otpCode.length !== OTP_LENGTH}
                data-testid="crm-auth-verify-otp"
                className="w-full"
              >
                {busy ? "正在验证…" : "登录并进入工作台"}
              </Button>
            </form>
          )}
          </TabsContent>

          <TabsContent
            value="password"
            forceMount
            className="mt-0 space-y-3 data-[state=inactive]:hidden"
          >
          <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-3" noValidate>
            <Input
              id="crm-auth-password-email"
              label="工作邮箱"
              type="email"
              autoComplete="email"
              placeholder="name@company.com"
              value={email}
              onFocus={() => prewarmAuthChallenge(fetchImpl)}
              onChange={(e) => setEmail(e.target.value)}
              disabled={busy}
              required
            />
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="crm-auth-password">密码</Label>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={busy}
                  data-testid="crm-auth-forgot-password"
                  onClick={() => switchView("reset")}
                  className="h-auto p-0 text-xs text-muted-foreground hover:text-foreground"
                >
                  忘记密码？
                </Button>
              </div>
              <div className="relative">
                <Input
                  id="crm-auth-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="请输入登录密码"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={busy}
                  data-testid="crm-auth-password-input"
                  className="pr-10"
                  required
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={busy}
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  aria-pressed={showPassword}
                  data-testid="crm-auth-toggle-password"
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute inset-y-0 right-1 my-auto h-8 w-8 text-muted-foreground hover:text-foreground"
                >
                  {showPassword ? (
                    <EyeOff className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Eye className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
            <Button
              type="submit"
              size="default"
              disabled={busy}
              data-testid="crm-auth-password-submit"
              className="w-full"
            >
              {busy ? "正在登录…" : "登录并进入工作台"}
            </Button>
          </form>
          </TabsContent>
        </Tabs>
      ) : (
        <>
          <div className="flex items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              data-testid="crm-auth-reset-back"
              onClick={() => switchView("password")}
              className="-ml-2 h-8 px-2 text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              返回登录
            </Button>
            <span className="text-sm font-medium text-foreground">重置登录密码</span>
          </div>

          {statusAndError}

          <div data-testid="crm-auth-reset-view" className="space-y-3">
          {resetStep === "request" ? (
            <form onSubmit={(e) => void handleResetRequestSubmit(e)} className="space-y-3" noValidate>
              <Input
                id="crm-auth-reset-email"
                label="注册邮箱"
                type="email"
                autoComplete="email"
                placeholder="name@company.com"
                value={email}
                onFocus={() => prewarmAuthChallenge(fetchImpl)}
                onChange={(e) => setEmail(e.target.value)}
                disabled={busy}
                required
              />
              <Button
                type="submit"
                size="default"
                disabled={busy}
                data-testid="crm-auth-reset-send"
                className="w-full"
              >
                {busy ? "发送中…" : "发送重置验证码"}
              </Button>
            </form>
          ) : null}

          {resetStep === "confirm" ? (
            <form onSubmit={(e) => void handleResetConfirmSubmit(e)} className="space-y-3" noValidate>
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm">
                <span className="truncate text-foreground">{email.trim()}</span>
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setResetStep("request");
                    setError(null);
                    setNotice(null);
                  }}
                  className="h-auto shrink-0 p-0 text-xs"
                >
                  修改邮箱
                </Button>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="crm-auth-reset-code">6 位重置验证码</Label>
                  <Button
                    type="button"
                    variant="link"
                    size="sm"
                    disabled={busy || resetCooldown > 0}
                    data-testid="crm-auth-reset-resend"
                    onClick={() => void requestResetCode(true)}
                    className="h-auto p-0 text-xs tabular-nums"
                  >
                    {resetCooldown > 0 ? `${resetCooldown}s 后可重发` : "重新发送验证码"}
                  </Button>
                </div>
                <Input
                  id="crm-auth-reset-code"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={OTP_INPUT_MAX_LENGTH}
                  placeholder="请输入 6 位数字验证码"
                  value={resetCode}
                  onChange={(e) => setResetCode(sanitizeOtpInput(e.target.value))}
                  disabled={busy}
                  data-numeric="true"
                  data-testid="crm-auth-reset-code-input"
                  className="tracking-[0.2em] tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="crm-auth-reset-password">新密码（至少 8 位）</Label>
                <div className="relative">
                  <Input
                    id="crm-auth-reset-password"
                    type={showResetPassword ? "text" : "password"}
                    autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH}
                    placeholder="请输入新密码"
                    value={resetPassword}
                    onChange={(e) => setResetPassword(e.target.value)}
                    disabled={busy}
                    data-testid="crm-auth-reset-password-input"
                    className="pr-10"
                    required
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    disabled={busy}
                    aria-label={showResetPassword ? "隐藏新密码" : "显示新密码"}
                    aria-pressed={showResetPassword}
                    data-testid="crm-auth-toggle-reset-password"
                    onClick={() => setShowResetPassword((prev) => !prev)}
                    className="absolute inset-y-0 right-1 my-auto h-8 w-8 text-muted-foreground hover:text-foreground"
                  >
                    {showResetPassword ? (
                      <EyeOff className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Eye className="h-4 w-4" aria-hidden="true" />
                    )}
                  </Button>
                </div>
              </div>

              <Input
                id="crm-auth-reset-password-confirm"
                label="确认新密码"
                type={showResetPassword ? "text" : "password"}
                autoComplete="new-password"
                minLength={MIN_PASSWORD_LENGTH}
                placeholder="请再次输入新密码"
                value={resetPasswordConfirm}
                onChange={(e) => setResetPasswordConfirm(e.target.value)}
                disabled={busy}
                data-testid="crm-auth-reset-password-confirm"
                required
              />

              <Button
                type="submit"
                size="default"
                disabled={busy}
                data-testid="crm-auth-reset-submit"
                className="w-full"
              >
                {busy ? "正在重置…" : "确认重置密码"}
              </Button>
            </form>
          ) : null}

          {resetStep === "done" ? (
            <div data-testid="crm-auth-reset-done" className="space-y-3 rounded-md border border-border bg-muted/30 p-3">
              <div className="flex items-start gap-2 text-sm text-foreground">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                <span>密码已重置，现在可以直接使用新密码登录数海获客。</span>
              </div>
              <Button
                type="button"
                size="default"
                data-testid="crm-auth-reset-to-login"
                onClick={() => {
                  setResetStep("request");
                  switchView("password");
                }}
                className="w-full"
              >
                返回密码登录
              </Button>
            </div>
          ) : null}
          </div>
        </>
      )}

      <Separator />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button asChild variant="outline" size="sm">
          <a href={loginUrl} data-testid="crm-sso-login">
            通过 modelxing.com 统一账号登录
          </a>
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onRetry}>
          重试
        </Button>
      </div>
    </div>
  );
}
