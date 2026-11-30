import { useEffect, useState, useCallback } from "react";
import { Table, Tag, Space, Select, Typography, message, Button, Modal, Input, Popconfirm, Alert } from "antd";
import { Helmet } from "react-helmet-async";
import { useTranslation } from "react-i18next";
import {
  getAdminFeedbacks,
  updateFeedbackStatus,
  replyFeedback,
  createAdminResetLink,
  type AdminFeedbackItem,
  type AdminResetLink,
} from "../api/client";

/** 与后端 password_reset.REQUEST_CONTENT_PREFIX 一致：登录页「忘记密码」写进收件箱的申请以此开头 */
export const RESET_REQUEST_PREFIX = "【找回密码申请】"; // i18n-exempt —— 数据值，须与后端写入的前缀逐字一致
import { adminLabel, formatAdminDate } from "./adminI18n";

const statusColorMap: Record<string, string> = {
  pending: "orange",
  read: "blue",
  resolved: "green",
};

const statusLabelKeyMap: Record<string, string> = {
  pending: "admin_crud.feedback.status.pending",
  read: "admin_crud.feedback.status.read",
  resolved: "admin_crud.feedback.status.resolved",
};

export default function AdminFeedbacksPage() {
  const { t, i18n } = useTranslation();
  const [items, setItems] = useState<AdminFeedbackItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string | undefined>();
  const [replyModal, setReplyModal] = useState<AdminFeedbackItem | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replying, setReplying] = useState(false);
  // 找回密码申请：就地生成重置链接（原先要另开「用户管理」搜账号，2026-11-30 管理员找不到入口）
  const [resetFor, setResetFor] = useState<{ item: AdminFeedbackItem; link: AdminResetLink } | null>(null);

  const fetchData = useCallback(() => {
    return getAdminFeedbacks({ page, size: 20, status: statusFilter })
      .then((res) => {
        setItems(res.items);
        setTotal(res.total);
      })
      .catch(() => {
        message.error(t("admin_crud.feedback.load_error"));
      })
      .finally(() => {
        setLoading(false);
      });
  }, [page, statusFilter, t]);

  // Spinner state for param changes is adjusted during render; the fetch
  // effect below only sets state from promise callbacks.
  const queryKey = `${page}|${statusFilter}`;
  const [prevQueryKey, setPrevQueryKey] = useState(queryKey);
  if (prevQueryKey !== queryKey) {
    setPrevQueryKey(queryKey);
    setLoading(true);
  }

  useEffect(() => {
    void fetchData();
  }, [fetchData]);

  const refresh = useCallback(() => {
    setLoading(true);
    void fetchData();
  }, [fetchData]);

  const handleStatusChange = async (id: number, status: string) => {
    try {
      await updateFeedbackStatus(id, status);
      message.success(t("admin_crud.feedback.status_updated"));
      refresh();
    } catch {
      message.error(t("admin_crud.common.action_failed"));
    }
  };

  const openReplyModal = (record: AdminFeedbackItem) => {
    setReplyModal(record);
    setReplyText(record.admin_reply || "");
  };

  const handleReply = async () => {
    if (!replyModal || !replyText.trim()) return;
    setReplying(true);
    try {
      await replyFeedback(replyModal.id, replyText.trim());
      message.success(t("admin_crud.feedback.reply_sent"));
      setReplyModal(null);
      setReplyText("");
      refresh();
    } catch {
      message.error(t("admin_crud.feedback.reply_failed"));
    } finally {
      setReplying(false);
    }
  };

  const handleResetLink = async (record: AdminFeedbackItem) => {
    try {
      setResetFor({ item: record, link: await createAdminResetLink(record.user_id) });
    } catch {
      message.error(t("admin_crud.common.action_failed"));
    }
  };

  const copyResetLink = async () => {
    if (!resetFor) return;
    try {
      await navigator.clipboard.writeText(resetFor.link.url);
      message.success(t("admin_crud.users.reset_link_copied"));
    } catch {
      message.error(t("admin_crud.common.action_failed"));
    }
  };

  // 整封邮件复制到剪贴板：没装桌面邮件程序（只用网页邮箱）时 mailto 点了没反应（2026-11-30 管理员实测），
  // 复制后在网页邮箱里粘贴即可——收件人、标题、正文一次带走
  const copyResetMail = async () => {
    if (!resetFor) return;
    const text = [
      `${t("admin_crud.feedback.reset_mail_to")}${resetFor.link.email}`,
      `${t("admin_crud.feedback.reset_mail_subject_label")}${t("admin_crud.feedback.reset_mail_subject")}`,
      "",
      t("admin_crud.feedback.reset_mail_body", { url: resetFor.link.url, username: resetFor.link.username }),
    ].join("\n");
    try {
      await navigator.clipboard.writeText(text);
      message.success(t("admin_crud.feedback.reset_mail_copied"));
    } catch {
      message.error(t("admin_crud.common.action_failed"));
    }
  };

  // 申请人留的联系方式与注册邮箱一致，才给「用邮件发送」——不一致时链接可能落到别人手里，先核实
  const contactMatches = !!resetFor?.item.contact &&
    resetFor.item.contact.trim().toLowerCase() === resetFor.link.email.trim().toLowerCase();
  const mailtoHref = resetFor && contactMatches
    ? `mailto:${encodeURIComponent(resetFor.link.email)}?subject=${encodeURIComponent(t("admin_crud.feedback.reset_mail_subject"))}&body=${encodeURIComponent(t("admin_crud.feedback.reset_mail_body", { url: resetFor.link.url, username: resetFor.link.username }))}`
    : null;

  const columns = [
    {
      title: t("admin_crud.column.user"),
      dataIndex: "username",
      width: 120,
    },
    {
      title: t("admin_crud.column.feedback"),
      dataIndex: "content",
      ellipsis: true,
    },
    {
      title: t("admin_crud.column.contact"),
      dataIndex: "contact",
      width: 180,
      render: (v: string | null) => v || "-",
    },
    {
      title: t("admin_crud.column.status"),
      dataIndex: "status",
      width: 100,
      render: (s: string) => (
        <Tag color={statusColorMap[s]}>{adminLabel(t, statusLabelKeyMap[s], s)}</Tag>
      ),
    },
    {
      title: t("admin_crud.column.submitted_at"),
      dataIndex: "created_at",
      width: 170,
      render: (value: string) => formatAdminDate(value, i18n.language),
    },
    {
      title: t("admin_crud.column.actions"),
      width: 360,
      render: (_: unknown, record: AdminFeedbackItem) => (
        <Space>
          <Button
            type={record.admin_reply ? "default" : "primary"}
            size="small"
            onClick={() => openReplyModal(record)}
          >
            {record.admin_reply ? t("admin_crud.feedback.view_reply") : t("admin_crud.feedback.reply")}
          </Button>
          {record.status !== "resolved" && record.content.startsWith(RESET_REQUEST_PREFIX) && (
            <Popconfirm
              title={t("admin_crud.users.reset_link_confirm")}
              okText={t("admin_crud.common.confirm")}
              cancelText={t("admin_crud.common.cancel")}
              onConfirm={() => handleResetLink(record)}
            >
              <Button size="small" type="primary" ghost>{t("admin_crud.feedback.reset_link_btn")}</Button>
            </Popconfirm>
          )}
          {record.status === "pending" && (
            <Button
              size="small"
              onClick={() => handleStatusChange(record.id, "read")}
            >
              {t("admin_crud.feedback.mark_read")}
            </Button>
          )}
          {record.status !== "resolved" && (
            <Button
              size="small"
              onClick={() => handleStatusChange(record.id, "resolved")}
            >
              {t("admin_crud.feedback.resolve")}
            </Button>
          )}
        </Space>
      ),
    },
  ];

  return (
    <>
      <Helmet>
        <title>{t("admin_crud.feedback.page_title")}</title>
      </Helmet>
      <div style={{ maxWidth: 1200, margin: "0 auto" }}>
        <Space style={{ marginBottom: 16, justifyContent: "space-between", width: "100%" }}>
          <Typography.Title level={4} style={{ margin: 0 }}>
            {t("admin_crud.feedback.heading")}
          </Typography.Title>
          <Select
            style={{ width: 140 }}
            placeholder={t("admin_crud.common.filter_status")}
            allowClear
            value={statusFilter}
            onChange={(v) => {
              setStatusFilter(v);
              setPage(1);
            }}
            options={[
              { value: "pending", label: t("admin_crud.feedback.status.pending") },
              { value: "read", label: t("admin_crud.feedback.status.read") },
              { value: "resolved", label: t("admin_crud.feedback.status.resolved") },
            ]}
          />
        </Space>
        <Table
          rowKey="id"
          columns={columns}
          dataSource={items}
          loading={loading}
          pagination={{
            current: page,
            total,
            pageSize: 20,
            onChange: setPage,
            showTotal: (count) => t("admin_crud.common.total_rows", { count }),
          }}
          size="middle"
        />
      </div>

      <Modal
        title={resetFor ? t("admin_crud.users.reset_link_title", { username: resetFor.link.username }) : ""}
        open={resetFor !== null}
        onCancel={() => setResetFor(null)}
        footer={null}
      >
        {resetFor && (
          <>
            <Typography.Paragraph type="secondary">{t("admin_crud.users.reset_link_note")}</Typography.Paragraph>
            <Typography.Paragraph>
              {t("admin_crud.users.reset_link_email", { email: resetFor.link.email })}
              {!resetFor.link.email_verified && t("admin_crud.users.reset_link_unverified")}
            </Typography.Paragraph>
            <Alert
              type={contactMatches ? "success" : "warning"}
              showIcon
              style={{ marginBottom: 12 }}
              message={contactMatches
                ? t("admin_crud.feedback.reset_contact_matches")
                : t("admin_crud.feedback.reset_contact_mismatch", { contact: resetFor.item.contact || "-" })}
            />
            <Input.TextArea value={resetFor.link.url} readOnly autoSize style={{ marginBottom: 12 }} />
            <Space wrap>
              <Button onClick={copyResetLink}>{t("admin_crud.users.reset_link_copy")}</Button>
              {mailtoHref && (
                <>
                  <Button type="primary" onClick={copyResetMail}>{t("admin_crud.feedback.reset_copy_mail")}</Button>
                  <Button href={mailtoHref}>{t("admin_crud.feedback.reset_send_email")}</Button>
                </>
              )}
              <Button
                onClick={async () => {
                  await handleStatusChange(resetFor.item.id, "resolved");
                  setResetFor(null);
                }}
              >
                {t("admin_crud.feedback.reset_mark_resolved")}
              </Button>
            </Space>
          </>
        )}
      </Modal>

      <Modal
        title={replyModal ? t("admin_crud.feedback.reply_modal_title", { username: replyModal.username }) : t("admin_crud.feedback.reply")}
        open={!!replyModal}
        onCancel={() => { setReplyModal(null); setReplyText(""); }}
        onOk={handleReply}
        okText={t("admin_crud.feedback.send_reply")}
        cancelText={t("admin_crud.common.cancel")}
        confirmLoading={replying}
        okButtonProps={{ disabled: !replyText.trim() }}
      >
        {replyModal && (
          <div style={{ marginBottom: 16 }}>
            <Typography.Text type="secondary">{t("admin_crud.feedback.user_feedback_label")}</Typography.Text>
            <div style={{
              background: "#faf8f5", padding: "8px 12px", borderRadius: 6,
              marginTop: 4, fontSize: 13, lineHeight: 1.6,
            }}>
              {replyModal.content}
            </div>
            {replyModal.contact && (
              <div style={{ marginTop: 8, fontSize: 12, color: "var(--fj-text-secondary)" }}>
                {t("admin_crud.feedback.contact_label", { contact: replyModal.contact })}
              </div>
            )}
          </div>
        )}
        <Typography.Text type="secondary">{t("admin_crud.feedback.admin_reply_label")}</Typography.Text>
        <Input.TextArea
          rows={4}
          value={replyText}
          onChange={(e) => setReplyText(e.target.value)}
          placeholder={t("admin_crud.feedback.reply_placeholder")}
          maxLength={2000}
          showCount
          style={{ marginTop: 4 }}
        />
        {replyModal?.replied_at && (
          <div style={{ marginTop: 8, fontSize: 12, color: "var(--fj-text-secondary)" }}>
            {t("admin_crud.feedback.last_reply_at", { date: formatAdminDate(replyModal.replied_at, i18n.language) })}
          </div>
        )}
      </Modal>
    </>
  );
}
