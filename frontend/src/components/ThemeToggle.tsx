import { Button, Dropdown } from "antd";
import { SunOutlined, MoonOutlined, DesktopOutlined } from "@ant-design/icons";
import { useTranslation } from "react-i18next";
import { useThemeStore, type ThemeMode } from "../stores/themeStore";

const MODES: ThemeMode[] = ["light", "dark", "system"];
const ICONS: Record<ThemeMode, React.ReactNode> = {
  light: <SunOutlined />,
  dark: <MoonOutlined />,
  system: <DesktopOutlined />,
};

/**
 * 顶栏的深浅色切换：一个按钮，图标是当前模式，点开再选（与旁边的语言按钮同一种做法）。
 * 和语言按钮一样鼠标悬停就弹出选项，一看便知是做什么的（2026-12-21 用户提）。
 * 原先是浅 / 深 / 跟随三段常驻，顶栏挤，每段只有 28×20，手机上难点准（2026-12-18 改）。
 */
export default function ThemeToggle() {
  const { t } = useTranslation();
  const mode = useThemeStore((s) => s.mode);
  const setMode = useThemeStore((s) => s.setMode);
  return (
    <Dropdown
      menu={{
        items: MODES.map((m) => ({ key: m, icon: ICONS[m], label: t(`theme.${m}`) })),
        selectedKeys: [mode],
        onClick: ({ key }) => setMode(key as ThemeMode),
      }}
    >
      <Button
        className="header-hit header-icon-btn"
        type="text"
        icon={ICONS[mode]}
        style={{ color: "var(--fj-ink)" }}
        aria-label={t("theme.button", { mode: t(`theme.${mode}`) })}
      />
    </Dropdown>
  );
}
