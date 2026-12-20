import { useState, useEffect, useCallback } from "react";
import { Badge, Popover, List, Button, Typography, Empty, Space, Tooltip, theme } from "antd";
import { BellOutlined } from "@ant-design/icons";
import { useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { useAuthStore } from "../stores/authStore";
import {
  getNotifications,
  getUnreadNotificationCount,
  markNotificationRead,
  markAllNotificationsRead,
  type NotificationItem,
} from "../api/client";

export default function NotificationBell() {
  const user = useAuthStore((s) => s.user);
  const location = useLocation();
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const [unreadCount, setUnreadCount] = useState(0);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);

  const fetchUnreadCount = useCallback(() => {
    if (!user) return;
    getUnreadNotificationCount().then(setUnreadCount).catch(() => {});
  }, [user]);

  useEffect(() => {
    fetchUnreadCount();
  }, [fetchUnreadCount, location.pathname]);

  const fetchNotifications = async () => {
    setLoading(true);
    try {
      const res = await getNotifications(1, 10);
      setItems(res.items);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  const handleOpenChange = (visible: boolean) => {
    setOpen(visible);
    if (visible) {
      fetchNotifications();
    }
  };

  const handleMarkRead = async (id: number) => {
    await markNotificationRead(id);
    setItems((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: true } : n)));
    setUnreadCount((c) => Math.max(0, c - 1));
  };

  const handleMarkAllRead = async () => {
    await markAllNotificationsRead();
    setItems((prev) => prev.map((n) => ({ ...n, is_read: true })));
    setUnreadCount(0);
  };

  if (!user) return null;

  const content = (
    <div style={{ width: 320 }}>
      {unreadCount > 0 && (
        <div style={{ textAlign: "right", marginBottom: 8 }}>
          <Button type="link" size="small" onClick={handleMarkAllRead}>
            {t("notifications.mark_all_read")}
          </Button>
        </div>
      )}
      {items.length === 0 ? (
        <Empty description={t("notifications.empty")} image={Empty.PRESENTED_IMAGE_SIMPLE} />
      ) : (
        <List
          loading={loading}
          dataSource={items}
          renderItem={(item) => (
            <List.Item
              style={{
                background: item.is_read ? undefined : "rgba(22,119,255,0.04)",
                padding: "8px 12px",
                cursor: item.is_read ? "default" : "pointer",
              }}
              onClick={() => !item.is_read && handleMarkRead(item.id)}
            >
              <List.Item.Meta
                title={
                  <Space>
                    {!item.is_read && <Badge status="processing" />}
                    <Typography.Text strong={!item.is_read} style={{ fontSize: 13 }}>
                      {item.title}
                    </Typography.Text>
                  </Space>
                }
                description={
                  <>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {item.content}
                    </Typography.Text>
                    <br />
                    <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                      {new Date(item.created_at).toLocaleString("zh-CN")}
                    </Typography.Text>
                  </>
                }
              />
            </List.Item>
          )}
        />
      )}
    </div>
  );

  return (
    <Popover
      content={content}
      title={t("notifications.title")}
      trigger="click"
      open={open}
      onOpenChange={handleOpenChange}
      placement="bottomRight"
    >
      <Badge count={unreadCount} size="small" offset={[2, -2]}>
        {/* 悬停显示「通知」；列表打开时不再挡在上面。底色、文字色、阴影与语言按钮的下拉菜单一致
            （antd 提示默认黑底），深色模式随主题变 */}
        <Tooltip
          title={t("notifications.title")}
          placement="bottom"
          open={open ? false : undefined}
          arrow={false}
          color={token.colorBgElevated}
          classNames={{ root: "header-hover-tip" }}
          styles={{ body: { color: token.colorText, boxShadow: token.boxShadowSecondary, borderRadius: token.borderRadiusLG } }}
        >
          <Button
            className="header-hit header-hit--narrow"
            type="text"
            icon={<BellOutlined style={{ fontSize: 16, color: "var(--fj-ink)" }} />}
            aria-label={t("a11y.button.notifications")}
            style={{ padding: 4, height: "auto" }}
          />
        </Tooltip>
      </Badge>
    </Popover>
  );
}
