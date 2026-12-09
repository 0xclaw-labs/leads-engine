/**
 * 同源页内登录 / 注册 / 重置密码客户端。
 *
 * 所有接口均走同源代理（/api/auth/*），由 platform-identity 直接下发 leads-engine_*
 * 会话 cookie，认证成功后无需跳转外部登录页即可进入工作台。
 */

import { RETRYABLE_CHALLENGE_CODES, solveAuthChallenge } from "@/lib/altcha-client";

export const OTP_LENGTH = 6;
/** 输入框 maxLength 放宽到 12，防止粘贴带空格或短横线的验证码（如 " 123 456 "）被浏览器提前截断。 */
export const OTP_INPUT_MAX_LENGTH = 12;
export const RESEND_COOLDOWN_SECONDS = 60;
export const MIN_PASSWORD_LENGTH = 8;

export type InlineAuthContext =
  | "otp_start"
  | "otp_verify"
  | "password"
  | "reset_start"
  | "reset_confirm";

export type InlineAuthRecovery =
  | { kind: "switch_otp"; label: string }
  | { kind: "switch_password"; label: string }
  | { kind: "switch_reset"; label: string }
  | { kind: "resend_code"; label: string }
  | { kind: "portal"; label: string };

export interface InlineAuthError {
  message: string;
  recovery?: InlineAuthRecovery;
}

export type InlineAuthResult =
  | { ok: true }
  | { ok: false; error: InlineAuthError };

/** 剥离所有非数字字符并截断到 6 位，兼容带空格、连字符或前缀文本的粘贴输入。 */
export function sanitizeOtpInput(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, OTP_LENGTH);
}

/** 轻量邮箱格式校验，避免无效输入触发无谓请求。 */
export function isValidAuthEmail(raw: string): boolean {
  const email = raw.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function formatRetryAt(retryAt?: string): string {
  if (!retryAt) return "";
  const at = new Date(retryAt);
  if (Number.isNaN(at.getTime())) return "";
  return at.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}

interface RawAuthErrorBody {
  error?: unknown;
  retryAt?: unknown;
}

/** 将后端机器错误码和状态码统一映射为中文提示与可执行恢复动作，不泄露原始码与状态字。 */
export function mapInlineAuthError(
  context: InlineAuthContext,
  status: number,
  body: RawAuthErrorBody | null,
): InlineAuthError {
  const code = typeof body?.error === "string" ? body.error.trim() : "";
  const retryAt = typeof body?.retryAt === "string" ? body.retryAt : undefined;

  if (status === 0) {
    return { message: "暂时连不上服务器，请检查网络后重试。" };
  }

  switch (code) {
    case "invalid_email":
      return { message: "请输入有效的邮箱地址。" };
    case "blocked_email_domain":
      return { message: "暂不支持临时邮箱，请改用常用工作邮箱。" };
    case "recipient_unknown":
      return {
        message: "该邮箱无法接收验证码，请核对邮箱地址或换用其他邮箱。",
        recovery: context === "otp_start" ? { kind: "switch_password", label: "改用密码登录" } : undefined,
      };
    case "otp_not_allowed":
      return {
        message: "当前应用暂不支持邮箱验证码登录，请改用密码登录。",
        recovery: { kind: "switch_password", label: "切换到密码登录" },
      };
    case "mailer_not_configured":
    case "email_delivery_failed":
      return {
        message: "验证码邮件暂时未能发出，请稍后重试或改用密码登录。",
        recovery: context === "otp_start" ? { kind: "switch_password", label: "改用密码登录" } : undefined,
      };
    case "invalid_code":
    case "invalid_otp":
      return {
        message: "验证码不正确或已过期，请核对后重试。",
        recovery: { kind: "resend_code", label: "重新获取验证码" },
      };
    case "email_code_expired":
      return {
        message: "验证码已过期，请重新获取验证码。",
        recovery: { kind: "resend_code", label: "重新获取验证码" },
      };
    case "email_code_too_many_attempts":
      return {
        message: "验证码尝试次数过多，请重新获取验证码。",
        recovery: { kind: "resend_code", label: "重新获取验证码" },
      };
    case "invalid_credentials":
      return {
        message: "邮箱或密码不正确，请核对后重试。",
        recovery: { kind: "switch_otp", label: "改用邮箱验证码登录" },
      };
    case "invalid_password":
      return { message: "新密码需为 8–128 位字符。" };
    case "weak_password":
      return { message: "密码强度不足，请换用更复杂的字母与数字组合。" };
    case "user_disabled":
      return {
        message: "当前账号已停用，请联系管理员或切换其他账号。",
        recovery: { kind: "portal", label: "前往统一账号门户" },
      };
    case "signup_not_allowed":
      return {
        message: "该邮箱尚未开通账号，请联系管理员或改用已有账号登录。",
        recovery: { kind: "switch_password", label: "改用已有账号密码登录" },
      };
    case "membership_required":
      return {
        message: "当前账号尚未开通数海获客席位，请联系主管理员或切换其他账号。",
        recovery: { kind: "portal", label: "通过统一账号门户切换账号" },
      };
    case "rate_limited": {
      const when = formatRetryAt(retryAt);
      return {
        message: when ? `操作过于频繁，请于 ${when} 后重试。` : "操作过于频繁，请稍后再试。",
      };
    }
    case "challenge_required":
      return { message: "安全核验未就绪，请重试一次。" };
    case "challenge_expired":
      return { message: "安全核验已超时，请重试一次。" };
    case "challenge_replayed":
      return { message: "本次安全核验已使用，请重试一次。" };
    case "challenge_invalid":
      return { message: "安全核验未通过，请刷新页面后重试。" };
    case "challenge_upgrade_required":
      return { message: "当前网络请求较频繁，正在重新安全核验，请重试。" };
    case "challenge_unavailable":
      return { message: "安全核验服务暂时不可用，请稍后重试。" };
    case "identity_busy":
      return { message: "当前登录人数较多，请稍后重试。" };
    case "identity_unavailable":
    case "session_store_unavailable":
    case "business_session_unavailable":
      return {
        message: "统一身份服务暂时不可用，请稍后重试。",
        recovery: { kind: "portal", label: "前往统一账号门户登录" },
      };
    default:
      break;
  }

  if (status === 429) {
    const when = formatRetryAt(retryAt);
    return { message: when ? `操作过于频繁，请于 ${when} 后重试。` : "操作过于频繁，请稍后再试。" };
  }
  if (status === 401) {
    if (context === "otp_verify" || context === "reset_confirm") {
      return {
        message: "验证码不正确或已过期，请核对后重试。",
        recovery: { kind: "resend_code", label: "重新获取验证码" },
      };
    }
    return {
      message: "邮箱或密码不正确，请核对后重试。",
      recovery: { kind: "switch_otp", label: "改用邮箱验证码登录" },
    };
  }
  if (status >= 500) {
    return {
      message: "统一身份服务暂时不可用，请稍后重试。",
      recovery: { kind: "portal", label: "前往统一账号门户登录" },
    };
  }
  if (context === "otp_start" || context === "reset_start") {
    return { message: "验证码发送未能完成，请检查邮箱后重试。" };
  }
  if (context === "reset_confirm") {
    return { message: "密码重置未能完成，请核对验证码与新密码后重试。" };
  }
  return { message: "登录未能完成，请稍后重试。" };
}

async function postAuthJsonRaw(
  path: string,
  payload: Record<string, unknown>,
  context: InlineAuthContext,
  fetchImpl: typeof fetch,
): Promise<{ result: InlineAuthResult; code: string }> {
  try {
    const response = await fetchImpl(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      return { result: { ok: true }, code: "" };
    }
    const body = (await response.json().catch(() => null)) as RawAuthErrorBody | null;
    const code = typeof body?.error === "string" ? body.error.trim() : "";
    return {
      result: { ok: false, error: mapInlineAuthError(context, response.status, body) },
      code,
    };
  } catch {
    return { result: { ok: false, error: mapInlineAuthError(context, 0, null) }, code: "" };
  }
}

async function postAuthJson(
  path: string,
  payload: Record<string, unknown>,
  context: InlineAuthContext,
  fetchImpl: typeof fetch,
): Promise<InlineAuthResult> {
  const { result } = await postAuthJsonRaw(path, payload, context, fetchImpl);
  return result;
}

async function postAuthJsonWithChallenge(
  path: string,
  payload: Record<string, unknown>,
  context: InlineAuthContext,
  fetchImpl: typeof fetch,
): Promise<InlineAuthResult> {
  const attempt = async (forceFresh: boolean) => {
    const challenge = await solveAuthChallenge({ fetchImpl, forceFresh });
    const body = challenge ? { ...payload, challenge } : payload;
    const { result, code } = await postAuthJsonRaw(path, body, context, fetchImpl);
    return { result, code, hadChallenge: Boolean(challenge) };
  };

  const first = await attempt(false);
  if (first.result.ok) {
    return first.result;
  }
  if (first.hadChallenge && RETRYABLE_CHALLENGE_CODES.has(first.code)) {
    const retry = await attempt(true);
    return retry.result;
  }
  return first.result;
}

export async function startEmailCode(
  email: string,
  options?: { purpose?: "password_reset" },
  fetchImpl: typeof fetch = fetch,
): Promise<InlineAuthResult> {
  const trimmed = email.trim();
  const payload: Record<string, unknown> = options?.purpose
    ? { email: trimmed, purpose: options.purpose }
    : { email: trimmed };
  const context: InlineAuthContext = options?.purpose === "password_reset" ? "reset_start" : "otp_start";
  return postAuthJsonWithChallenge("/api/auth/email/code/start", payload, context, fetchImpl);
}

export async function verifyEmailCode(
  email: string,
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InlineAuthResult> {
  return postAuthJson(
    "/api/auth/email/code/verify",
    { email: email.trim(), code: sanitizeOtpInput(code) },
    "otp_verify",
    fetchImpl,
  );
}

export async function signInWithPassword(
  email: string,
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InlineAuthResult> {
  return postAuthJsonWithChallenge(
    "/api/auth/password",
    { email: email.trim(), password },
    "password",
    fetchImpl,
  );
}

export async function confirmPasswordReset(
  email: string,
  code: string,
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<InlineAuthResult> {
  return postAuthJsonWithChallenge(
    "/api/auth/password/reset/confirm",
    { email: email.trim(), code: sanitizeOtpInput(code), password },
    "reset_confirm",
    fetchImpl,
  );
}
