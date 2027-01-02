import type { ReactNode } from "react";
import { Drawer, Menu, Segmented, Tag, type MenuProps } from "antd";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  LeftOutlined,
  UnorderedListOutlined,
  TranslationOutlined,
  RobotOutlined,
  FontSizeOutlined,
  EllipsisOutlined,
  SunOutlined,
  MoonOutlined,
  DesktopOutlined,
} from "@ant-design/icons";
import SourceAttribution from "../SourceAttribution";
import { useThemeStore, type ThemeMode } from "../../stores/themeStore";
import "./readerMobileShell.css";

/**
 * 手机（≤768px）阅读页的外壳：顶部一行（返回 · 经名 · 卷）+ 底部五格工具栏 + 三张底部抽屉。
 * 只由 TextReaderPage 的 phone 分支渲染；电脑与平板不经过这里。
 */

export function ReaderMobileTopBar({
  title,
  juanSelect,
  hidden,
  onBack,
  onTitleClick,
}: {
  title: ReactNode;
  juanSelect: ReactNode;
  hidden: boolean;
  onBack: () => void;
  onTitleClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className={`reader-m-topbar${hidden ? " is-hidden" : ""}`} aria-hidden={hidden || undefined}>
      <button type="button" className="reader-m-back" onClick={onBack} aria-label={t("reader.mshell.back")}>
        <LeftOutlined />
      </button>
      <button
        type="button"
        className="reader-m-title"
        onClick={onTitleClick}
        aria-label={t("reader.mshell.title_aria")}
      >
        <span className="reader-m-title-text">{title}</span>
      </button>
      <div className="reader-m-juan">{juanSelect}</div>
    </div>
  );
}

export function ReaderMobileToolbar({
  hidden,
  tocDisabled,
  vernacularOn,
  showVernacular,
  onToc,
  onToggleVernacular,
  onAsk,
  onAppearance,
  onMore,
}: {
  hidden: boolean;
  tocDisabled: boolean;
  vernacularOn: boolean;
  /** 逐段白话没过评测门之前不显示这一格（PARAGRAPH_VERNACULAR_ENABLED） */
  showVernacular: boolean;
  onToc: () => void;
  onToggleVernacular: () => void;
  onAsk: () => void;
  onAppearance: () => void;
  onMore: () => void;
}) {
  const { t } = useTranslation();
  return (
    <nav
      className={`reader-m-toolbar${hidden ? " is-hidden" : ""}${showVernacular ? "" : " is-4"}`}
      aria-label={t("reader.mshell.toolbar")}
      aria-hidden={hidden || undefined}
    >
      <button type="button" className="reader-m-tool" onClick={onToc} disabled={tocDisabled}>
        <UnorderedListOutlined />
        <span>{t("reader.mshell.toc")}</span>
      </button>
      {showVernacular && (
        <button
          type="button"
          className={`reader-m-tool${vernacularOn ? " is-on" : ""}`}
          aria-pressed={vernacularOn}
          onClick={onToggleVernacular}
        >
          <TranslationOutlined />
          <span>{t("reader.mshell.vernacular")}</span>
        </button>
      )}
      <button type="button" className="reader-m-tool" onClick={onAsk}>
        <RobotOutlined />
        <span>{t("reader.mshell.ask")}</span>
      </button>
      <button type="button" className="reader-m-tool" onClick={onAppearance}>
        <FontSizeOutlined />
        <span>{t("reader.mshell.appearance")}</span>
      </button>
      <button type="button" className="reader-m-tool" onClick={onMore}>
        <EllipsisOutlined />
        <span>{t("reader.nav.more")}</span>
      </button>
    </nav>
  );
}

/** 字号与日夜：A- / A+ 复用阅读页原有字号控件；主题复用全站主题开关的同一份状态。 */
export function ReaderAppearanceSheet({
  open,
  onClose,
  fontControls,
  bodyScript,
  onBodyScriptChange,
}: {
  open: boolean;
  onClose: () => void;
  fontControls: ReactNode;
  /** 正文：繁体原文 / 简体（只改显示）。不传就不显示这一行。 */
  bodyScript?: "trad" | "simp";
  onBodyScriptChange?: (s: "trad" | "simp") => void;
}) {
  const { t } = useTranslation();
  const mode = useThemeStore((s) => s.mode);
  const setMode = useThemeStore((s) => s.setMode);
  return (
    <Drawer
      placement="bottom"
      height="auto"
      open={open}
      onClose={onClose}
      title={t("reader.mshell.appearance")}
      rootClassName="reader-m-sheet reader-m-appearance"
    >
      <div className="reader-m-sheet-row">
        <span className="reader-m-sheet-label">{t("reader.font.size")}</span>
        {fontControls}
      </div>
      {bodyScript && onBodyScriptChange && (
        <div className="reader-m-sheet-row">
          <span className="reader-m-sheet-label">{t("reader.script.label")}</span>
          <Segmented
            className="reader-script-segmented"
            value={bodyScript}
            onChange={(v) => onBodyScriptChange(v as "trad" | "simp")}
            options={[
              { value: "trad", label: t("reader.script.trad") },
              { value: "simp", label: t("reader.script.simp") },
            ]}
          />
        </div>
      )}
      <div className="reader-m-sheet-row">
        <span className="reader-m-sheet-label">{t("reader.mshell.theme")}</span>
        <Segmented
          value={mode}
          onChange={(v) => setMode(v as ThemeMode)}
          options={[
            { value: "light", icon: <SunOutlined />, label: t("reader.mshell.theme_light") },
            { value: "dark", icon: <MoonOutlined />, label: t("reader.mshell.theme_dark") },
            { value: "system", icon: <DesktopOutlined />, label: t("reader.mshell.theme_system") },
          ]}
        />
      </div>
    </Drawer>
  );
}

/** 出处：藏经名 + 数据源署名（CBETA / 84000 的署名是许可条件，手机上不能丢）。 */
function SourceBlock({ textId, canonLabel, punctuation }: {
  textId: number; canonLabel?: string | null; punctuation?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <div className="reader-m-source">
      <div className="reader-m-sheet-label">{t("reader.mshell.source_section")}</div>
      {canonLabel ? <Tag>{canonLabel}</Tag> : null}
      <SourceAttribution textId={textId} />
      {punctuation ? <div className="reader-m-punctuation">{punctuation}</div> : null}
    </div>
  );
}

/** 更多：原「更多」菜单的全部项（收藏 / 标注 / 目次 / 引用 / 行首 / 导出 / 校勘 / 读诵 / 跨藏对照 / 高丽藏）+ 出处。 */
export function ReaderMoreSheet({
  open,
  onClose,
  items,
  extra,
  textId,
  canonLabel,
  punctuation,
}: {
  open: boolean;
  onClose: () => void;
  items: MenuProps["items"];
  extra?: ReactNode;
  textId: number;
  canonLabel?: string | null;
  punctuation?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <Drawer
      placement="bottom"
      height="auto"
      open={open}
      onClose={onClose}
      title={t("reader.nav.more")}
      rootClassName="reader-m-sheet reader-m-more"
    >
      {/* 叶子项点完就收起抽屉；「导出」「行首」这类子菜单只展开，不收 */}
      <Menu mode="inline" selectable={false} items={items} onClick={onClose} className="reader-m-more-menu" />
      {extra ? <div className="reader-m-sheet-row">{extra}</div> : null}
      <SourceBlock textId={textId} canonLabel={canonLabel} punctuation={punctuation} />
    </Drawer>
  );
}

/** 点经名：经名全称 + 出处 + 原面包屑的去处（首页 / 读经 / 经典详情）。 */
export function ReaderInfoSheet({
  open,
  onClose,
  title,
  textId,
  canonLabel,
  punctuation,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  textId: number;
  canonLabel?: string | null;
  punctuation?: string | null;
}) {
  const { t } = useTranslation();
  return (
    <Drawer
      placement="bottom"
      height="auto"
      open={open}
      onClose={onClose}
      title={t("reader.mshell.info_title")}
      rootClassName="reader-m-sheet reader-m-info"
    >
      <div className="reader-m-info-title">{title}</div>
      <SourceBlock textId={textId} canonLabel={canonLabel} punctuation={punctuation} />
      <div className="reader-m-info-links">
        <Link to="/" onClick={onClose}>{t("reader.breadcrumb.home")}</Link>
        <Link to="/read" onClick={onClose}>{t("nav.read")}</Link>
        <Link to={`/texts/${textId}`} onClick={onClose}>{t("reader.breadcrumb.detail")}</Link>
      </div>
    </Drawer>
  );
}

/** 没有 CBETA 目次的多卷经：「目录」按钮退回到卷目列表。 */
export function ReaderJuanListSheet({
  open,
  onClose,
  juans,
  current,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  juans: { value: number; label: string }[];
  current: number;
  onPick: (juan: number) => void;
}) {
  const { t } = useTranslation();
  return (
    <Drawer
      placement="bottom"
      height="70vh"
      open={open}
      onClose={onClose}
      title={t("reader.mshell.juan_list")}
      rootClassName="reader-m-sheet"
    >
      <ul className="reader-m-juan-list">
        {juans.map((j) => (
          <li key={j.value}>
            <button
              type="button"
              className={j.value === current ? "is-current" : undefined}
              aria-current={j.value === current ? "true" : undefined}
              onClick={() => {
                onPick(j.value);
                onClose();
              }}
            >
              {j.label}
            </button>
          </li>
        ))}
      </ul>
    </Drawer>
  );
}
