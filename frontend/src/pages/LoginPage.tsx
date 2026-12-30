import { useState, useEffect, useRef } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { Alert, Card, Form, Input, Button, Modal, Typography, Tabs, Divider, message, Space } from "antd";
import { UserOutlined, LockOutlined, MailOutlined, GithubOutlined, GoogleOutlined } from "@ant-design/icons";
import { useTranslation } from "react-i18next";
import { Helmet } from "react-helmet-async";
import axios from "axios";
import { useAuthStore } from "../stores/authStore";
import api, { submitPasswordResetRequest } from "../api/client";

const { Title, Text } = Typography;

interface ApiErrorData {
  detail?: string | Array<{ msg?: string }>;
}

/**
 * 登录成功后的回跳目标。用 sessionStorage 而非 location.state：OAuth 流程
 * 经第三方往返后 state 必然丢失，sessionStorage 两条路径通吃。
 * 只接受站内相对路径，防 open-redirect。
 */
function consumeReturnTo(): string {
  try {
    const v = sessionStorage.getItem("fojin.login.returnTo");
    sessionStorage.removeItem("fojin.login.returnTo");
    if (v && v.startsWith("/") && !v.startsWith("//")) return v;
  } catch { /* ignore */ }
  return "/";
}

function getApiErrorDetail(err: unknown): ApiErrorData["detail"] | undefined {
  if (!axios.isAxiosError<ApiErrorData>(err)) return undefined;
  return err.response?.data?.detail;
}

export default function LoginPage() {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const setAuth = useAuthStore((s) => s.setAuth);
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState("login");
  const [searchParams] = useSearchParams();

  // 已登录的人不该停在登录页（生产实测：整张表单照常画出、浏览器还自动填上账号
  // 密码，没有任何「你已登录」的迹象）。直接送去 returnTo / 首页，replace 掉
  // /login 这条历史，后退键不会再把人弹回来。
  //
  // 只看「到达这一页的那一刻」是否已登录，而不是盯着实时的 user：在本页登录成功
  // 时 setAuth 会先让 user 变非空，盯实时值的话这里会在 handleLogin 自己的
  // navigate(consumeReturnTo()) 之后再跑一遍 —— 那时 returnTo 已被消费，人就被
  // 从目的地拽回首页。OAuth 回调（?code / ?error / ?provider）照旧交给下面那段
  // effect 处理，不在这里截走。
  const [arrivedSignedIn] = useState(() => useAuthStore.getState().user != null);
  const isOAuthCallback = searchParams.has("code") || searchParams.has("error") || searchParams.has("provider");
  const bounceSignedIn = arrivedSignedIn && !isOAuthCallback;
  // consumeReturnTo() 读完即删，StrictMode 的二次 effect 会读到空、改送首页；
  // ref 在那次模拟卸载/重挂之间保留，保证只跳一次。
  const bounced = useRef(false);
  useEffect(() => {
    if (!bounceSignedIn || bounced.current) return;
    bounced.current = true;
    navigate(consumeReturnTo(), { replace: true });
  }, [bounceSignedIn, navigate]);

  // Handle OAuth callback: ?provider=github&code=xxx
  // The backend redirects with a one-time exchange code (NOT a JWT) to
  // keep tokens out of nginx access logs, browser history, and Referer.
  useEffect(() => {
    const code = searchParams.get("code");
    const provider = searchParams.get("provider");
    const error = searchParams.get("error");

    if (error) {
      message.error(t("auth.oauth_fail_with_error", { error }));
      return;
    }

    if (code && provider) {
      (async () => {
        try {
          const { data: tokenData } = await api.post("/auth/oauth/exchange", { code });
          const token = tokenData.access_token;
          const { data: user } = await api.get("/auth/me", {
            headers: { Authorization: `Bearer ${token}` },
          });
          setAuth(token, user);
          message.success(t("auth.oauth_success", {
            provider: provider === "github" ? "GitHub" : "Google",
          }));
          navigate(consumeReturnTo(), { replace: true });
        } catch {
          message.error(t("auth.oauth_fail_retry"));
          navigate("/login", { replace: true });
        }
      })();
    }
  }, [searchParams, setAuth, navigate, t]);

  const handleLogin = async (values: { username: string; password: string }) => {
    setLoading(true);
    try {
      const { data: tokenData } = await api.post("/auth/login", values);
      const { data: user } = await api.get("/auth/me", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      setAuth(tokenData.access_token, user);
      message.success(t("auth.login_success"));
      navigate(consumeReturnTo());
    } catch (err: unknown) {
      const detail = getApiErrorDetail(err);
      message.error(typeof detail === "string" ? detail : t("auth.login_fail"));
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (values: {
    username: string;
    email: string;
    password: string;
    display_name?: string;
  }) => {
    setLoading(true);
    try {
      await api.post("/auth/register", values);
      message.success(t("auth.register_success"));
      setActiveTab("login");
    } catch (err: unknown) {
      const detail = getApiErrorDetail(err);
      const msg = Array.isArray(detail)
        ? detail
            .map((d) => d.msg)
            .filter((value): value is string => Boolean(value))
            .join("; ") || t("auth.register_fail")
        : detail || t("auth.register_fail");
      message.error(msg);
    } finally {
      setLoading(false);
    }
  };

  // 跳转前不画表单，免得已登录的人看见它闪一下。
  if (bounceSignedIn) return null;

  return (
    <div
      style={{
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        minHeight: "calc(100vh - 200px)",
        padding: 24,
      }}
    >
      <Helmet>
        <title>{`${t("auth.login")} - ${t("app.name")}`}</title>
      </Helmet>
      <Card style={{ width: 420 }}>
        <Title level={3} style={{ textAlign: "center", marginBottom: 24 }}>
          {t("app.name")}
        </Title>
        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          centered
          items={[
            {
              key: "login",
              label: t("auth.login"),
              children: (
                <>
                  <Form onFinish={handleLogin} layout="vertical">
                    <Form.Item name="username" rules={[{ required: true, message: t("auth.username_required") }]}>
                      {/* 手机键盘会把首字母自动大写（lotus→Lotus），曾让人登不上、只好申请找回密码（2026-11-30） */}
                      <Input prefix={<UserOutlined />} placeholder={t("auth.username_or_email")} size="large" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                    </Form.Item>
                    <Form.Item
                      name="password"
                      rules={[{ required: true, message: t("auth.password_required") }]}
                      style={{ marginBottom: 8 }}
                    >
                      <Input.Password prefix={<LockOutlined />} placeholder={t("auth.password")} size="large" />
                    </Form.Item>
                    <div style={{ textAlign: "right", marginBottom: 16 }}>
                      <ForgotPasswordLink />
                    </div>
                    <Form.Item>
                      <Button type="primary" htmlType="submit" loading={loading} block size="large">
                        {t("auth.login")}
                      </Button>
                    </Form.Item>
                  </Form>
                  <SocialLoginButtons />
                </>
              ),
            },
            {
              key: "register",
              label: t("auth.register"),
              children: (
                <Form onFinish={handleRegister} layout="vertical">
                  <Form.Item name="username" rules={[{ required: true, message: t("auth.username_required") }]}>
                    <Input prefix={<UserOutlined />} placeholder={t("auth.username")} size="large" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                  </Form.Item>
                  <Form.Item
                    name="email"
                    rules={[
                      { required: true, message: t("auth.email_required") },
                      { type: "email", message: t("auth.email_invalid") },
                    ]}
                  >
                    <Input prefix={<MailOutlined />} placeholder={t("auth.email")} size="large" type="email" autoComplete="email" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
                  </Form.Item>
                  <Form.Item
                    name="password"
                    rules={[
                      { required: true, message: t("auth.password_required") },
                      { min: 8, message: t("auth.password_min") },
                      { pattern: /[a-zA-Z]/, message: t("auth.password_letter") },
                      { pattern: /\d/, message: t("auth.password_digit") },
                    ]}
                  >
                    <Input.Password prefix={<LockOutlined />} placeholder={t("auth.password_hint")} size="large" />
                  </Form.Item>
                  <Form.Item name="display_name">
                    <Input prefix={<UserOutlined />} placeholder={t("auth.display_name")} size="large" />
                  </Form.Item>
                  <Form.Item>
                    <Button type="primary" htmlType="submit" loading={loading} block size="large">
                      {t("auth.register")}
                    </Button>
                  </Form.Item>
                </Form>
              ),
            },
          ]}
        />
        <div style={{ textAlign: "center", marginTop: 16, fontSize: 12 }}>
          <Link to="/privacy" style={{ color: "var(--fj-ink-soft)" }}>{t("footer.privacy")}</Link>
        </div>
      </Card>
    </div>
  );
}


function SocialLoginButtons() {
  const { t } = useTranslation();

  return (
    <>
      <Divider plain>
        <Text type="secondary" style={{ fontSize: 12 }}>{t("auth.social_login_divider")}</Text>
      </Divider>
      <Space direction="vertical" style={{ width: "100%" }} size="middle">
        <Button
          icon={<GithubOutlined />}
          block
          size="large"
          onClick={async () => { try { const { data } = await api.get("/auth/github/login"); window.location.href = data.url; } catch { message.error(t("auth.github_login_fail")); } }}
        >
          {t("auth.github_login")}
        </Button>
        <Button
          icon={<GoogleOutlined />}
          block
          size="large"
          onClick={async () => { try { const { data } = await api.get("/auth/google/login"); window.location.href = data.url; } catch { message.error(t("auth.google_login_fail")); } }}
        >
          {t("auth.google_login")}
        </Button>
      </Space>
    </>
  );
}


/**
 * 「忘记密码？」：没有发信服务，所以是「提交申请 → 管理员核实 → 发一次性链接」。
 * 申请接口不论账号是否存在都回同一句话；这里的文案也照此写，不说「已找到你的账号」。
 * 打开与提交各记一次埋点，用来判断值不值得做邮件自助重置（2026-11-09 定）。
 */
function ForgotPasswordLink() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState(false);

  const show = () => {
    setOpen(true);
    if (typeof umami !== "undefined") umami.track("forgot_password_open");
  };

  const onFinish = async (values: { account: string; contact: string }) => {
    setSending(true);
    try {
      await submitPasswordResetRequest(values.account, values.contact);
      setDone(true);
      if (typeof umami !== "undefined") umami.track("forgot_password_submit");
    } catch {
      message.error(t("auth.forgot.fail"));
    } finally {
      setSending(false);
    }
  };

  return (
    <>
      <Button type="link" size="small" className="tap-hit" style={{ padding: 0, color: "var(--fj-accent)" }} onClick={show}>
        {t("auth.forgot_password")}
      </Button>
      <Modal
        open={open}
        title={t("auth.forgot.title")}
        footer={null}
        onCancel={() => setOpen(false)}
        destroyOnHidden
      >
        {done ? (
          <Alert type="success" showIcon message={t("auth.forgot.done")} />
        ) : (
          <>
            <Alert type="info" message={t("auth.forgot.oauth_hint")} style={{ marginBottom: 12 }} />
            <Text style={{ display: "block", marginBottom: 12 }}>{t("auth.forgot.how")}</Text>
            <Form layout="vertical" onFinish={onFinish}>
              <Form.Item
                name="account"
                label={t("auth.forgot.account")}
                rules={[{ required: true, whitespace: true, message: t("auth.forgot.account_required") }]}
              >
                <Input maxLength={200} autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} />
              </Form.Item>
              <Form.Item
                name="contact"
                label={t("auth.forgot.contact")}
                extra={t("auth.forgot.contact_note")}
                rules={[{ required: true, whitespace: true, min: 3, message: t("auth.forgot.contact_required") }]}
              >
                <Input maxLength={200} />
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={sending} block>
                {t("auth.forgot.submit")}
              </Button>
            </Form>
          </>
        )}
      </Modal>
    </>
  );
}
