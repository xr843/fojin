import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AutoComplete, Button, Segmented, Tooltip } from "antd";
import { CaretRightOutlined, CloseOutlined, DownOutlined, PauseOutlined, UpOutlined } from "@ant-design/icons";
import { BANDS, TIMELINE_END, TIMELINE_START, dynastyAt } from "../../data/historyDynasties";
import { bandLabel } from "./historyBands";
import "./historyFullscreen.css";

/** 全屏时间轴的倍速（每拍间隔除以它） */
export type FsSpeed = 1 | 2 | 4;
const FS_SPEEDS: FsSpeed[] = [1, 2, 4];

/** 色带上的年份刻度：每 200 年一个 */
const TICKS = Array.from({ length: Math.floor((TIMELINE_END - TIMELINE_START) / 200) + 1 }, (_, i) => TIMELINE_START + i * 200);

const pct = (y: number) => `${((y - TIMELINE_START) / (TIMELINE_END - TIMELINE_START)) * 100}%`;

export interface HistoryFullscreenProps {
  /** 地图本体（页面自己渲染 HistoryMap，传进来铺满） */
  map: ReactNode;
  /** 地图说明（同普通版面地图左上角那句） */
  caption: string;
  /** 年份游标（与长卷同一个 ?y=） */
  cursor: number | null;
  /** 那一年在世的人（已按界面语言转好名字） */
  alive: Array<{ id: string; name: string }>;
  onPickPerson: (id: string, via: string) => void;
  onYear: (year: number, via: string) => void;
  playing: boolean;
  onTogglePlay: () => void;
  speed: FsSpeed;
  onSpeed: (s: FsSpeed) => void;
  /** 找人：与长卷共用同一份搜索状态与候选 */
  search: string;
  searchOptions: Array<{ value: string; label: string; disabled?: boolean }>;
  onSearch: (s: string) => void;
  onSearchSelect: (id: string) => void;
  /** 导览 / 大事进行中时，左下卡片顶部显示的说明（页面拼好传进来） */
  notice?: ReactNode;
  /** 图例插槽：地图图例组件（HistoryMapLegend）接在这里，不给就不渲染 */
  legend?: ReactNode;
  onExit: () => void;
  /** 手机（≤768px）：左下卡片改底部抽屉、时间轴条只留色带 + 游标 + 播放 */
  phone: boolean;
  /** 朝代名等按界面语言转简繁 */
  L: (s: string) => string;
}

/**
 * 佛教史「全屏地图」（借鉴「江山时序」）：地图铺满视口，底部朝代时间轴，左上找人，左下当年概况。
 * 状态全部由 HistoryPage 持有（年份游标、播放、选中的人、导览），这里只负责摆放与交互转发，
 * 进出全屏时这些状态都不丢。人物卡沿用页面的 Drawer（右侧 / 手机底部）。
 */
export default function HistoryFullscreen(props: HistoryFullscreenProps) {
  const { map, caption, cursor, alive, onPickPerson, onYear, playing, onTogglePlay, speed, onSpeed, notice, legend, onExit, phone, L } = props;
  const { t } = useTranslation();
  const dyn = cursor === null ? null : dynastyAt(cursor);
  // 手机：概况卡默认收成一行，点开再看名单
  const [sheetOpen, setSheetOpen] = useState(false);
  // 色带区的实际宽度（决定朝代名写全名、简称还是不写）
  const bandsRef = useRef<HTMLDivElement>(null);
  const [trackPx, setTrackPx] = useState(0);
  useEffect(() => {
    const el = bandsRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setTrackPx(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // 年份输入框：打字时先存草稿（记着是在哪一年上打的），回车 / 失焦再跳；年份被别处改了草稿就作废
  const [draftAt, setDraftAt] = useState<{ at: number | null; v: string } | null>(null);
  const draft = draftAt && draftAt.at === cursor ? draftAt.v : null;
  const setDraft = (v: string | null) => setDraftAt(v === null ? null : { at: cursor, v });
  const commitDraft = () => {
    if (draft === null) return;
    const y = Math.round(Number(draft));
    setDraft(null);
    if (draft.trim() !== "" && Number.isFinite(y)) onYear(Math.min(TIMELINE_END, Math.max(TIMELINE_START, y)), "input");
  };

  const playBtn = (
    <Button
      className="history-fs-play"
      type="primary"
      shape={phone ? "circle" : "default"}
      icon={playing ? <PauseOutlined /> : <CaretRightOutlined />}
      onClick={onTogglePlay}
      aria-pressed={playing}
      aria-label={playing ? t("history.pause") : t("history.play_years")}
    >
      {phone ? null : playing ? t("history.pause") : t("history.play_years")}
    </Button>
  );

  const summary = (
    <div className="history-fs-summary">
      {cursor === null ? (
        <span className="history-fs-hint">{t("history.fs_hint")}</span>
      ) : (
        <>
          <strong className="history-fs-year">{t("history.fs_year", { y: cursor })}</strong>
          {dyn && <span className="history-fs-dyn">{L(dyn.name)}</span>}
          <span className="history-fs-count">{t("history.fs_alive", { n: alive.length })}</span>
        </>
      )}
    </div>
  );

  const cardBody = (
    <>
      {notice && <div className="history-fs-notice">{notice}</div>}
      {!phone && summary}
      <div className="history-fs-caption">{caption}</div>
      {cursor !== null && (
        <div className="history-fs-alive">
          {alive.length === 0
            ? <span className="history-fs-hint">{t("history.cursor_none")}</span>
            : alive.map((p) => (
                <button key={p.id} type="button" className="history-chip" onClick={() => onPickPerson(p.id, "fs-alive")}>
                  {p.name}
                </button>
              ))}
        </div>
      )}
      {/* 图例插槽：HistoryMapLegend 接在这里（B 分支提供） */}
      {legend ? <div className="history-fs-legend">{legend}</div> : null}
    </>
  );

  return (
    <div className={`history-fs${phone ? " history-fs--phone" : ""}`} role="region" aria-label={t("history.fs_title")}>
      <div className="history-fs-map">{map}</div>

      <div className="history-fs-top">
        <AutoComplete
          className="history-fs-search"
          options={props.searchOptions}
          value={props.search}
          onChange={props.onSearch}
          onSelect={(id: string) => props.onSearchSelect(id)}
          placeholder={t("history.search_placeholder")}
          aria-label={t("history.search_placeholder")}
          allowClear
        />
        <Tooltip title={phone ? null : t("history.fs_exit_tip")}>
          <Button className="history-fs-exit" icon={<CloseOutlined />} onClick={onExit}>
            {t("history.fs_exit")}
          </Button>
        </Tooltip>
      </div>

      {phone ? (
        <section className={`history-fs-card history-fs-sheet${sheetOpen ? " is-open" : ""}`} aria-label={t("history.fs_card")}>
          <button type="button" className="history-fs-sheet-head" aria-expanded={sheetOpen} onClick={() => setSheetOpen((v) => !v)}>
            {summary}
            {sheetOpen ? <DownOutlined aria-label={t("history.fs_collapse")} /> : <UpOutlined aria-label={t("history.fs_expand")} />}
          </button>
          {sheetOpen && <div className="history-fs-sheet-body">{cardBody}</div>}
        </section>
      ) : (
        <section className="history-fs-card" aria-label={t("history.fs_card")}>
          {cardBody}
        </section>
      )}

      <div className="history-fs-bar">
        {playBtn}
        <div className="history-fs-track">
          <div className="history-fs-bands" aria-hidden ref={bandsRef}>
            {BANDS.filter((b) => !phone || b.row === 0).map((b) => {
              const label = bandLabel(b.name, b.to - b.from, trackPx, phone);
              return (
                <div
                  key={`${b.name}-${b.from}`}
                  className={`history-fs-band history-fs-band--${b.row}${dyn && dyn.name === b.name && dyn.from === b.from ? " is-on" : ""}${label === null ? " history-fs-band--short" : ""}`}
                  style={{ left: pct(b.from), width: pct(TIMELINE_START + b.to - b.from) }}
                  title={`${L(b.name)} ${b.from}–${b.to}`}
                >
                  <span>{L(label ?? b.name)}</span>
                </div>
              );
            })}
            {!phone &&
              TICKS.map((y) => (
                <span key={y} className="history-fs-tick" style={{ left: pct(y) }}>
                  {y}
                </span>
              ))}
          </div>
          {cursor !== null && <div className="history-fs-cursor" style={{ left: pct(cursor) }} aria-hidden />}
          <input
            type="range"
            className="history-fs-range"
            min={TIMELINE_START}
            max={TIMELINE_END}
            step={1}
            value={cursor ?? TIMELINE_START}
            aria-label={t("history.fs_timeline")}
            aria-valuetext={cursor === null ? t("history.cursor_prompt") : t("history.fs_year", { y: cursor })}
            onChange={(e) => onYear(Number(e.target.value), "drag")}
          />
        </div>
        {!phone && (
          <>
            <input
              type="number"
              className="history-fs-year-input"
              min={TIMELINE_START}
              max={TIMELINE_END}
              value={draft ?? (cursor === null ? "" : String(cursor))}
              placeholder={t("history.fs_year_placeholder")}
              aria-label={t("history.fs_year_input")}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitDraft();
              }}
            />
            <Segmented
              size="small"
              className="history-fs-speed"
              aria-label={t("history.fs_speed")}
              value={speed}
              onChange={(v) => onSpeed(v as FsSpeed)}
              options={FS_SPEEDS.map((s) => ({ label: `${s}×`, value: s }))}
            />
            <span className="history-fs-keys">{t("history.fs_keys")}</span>
          </>
        )}
      </div>
    </div>
  );
}
