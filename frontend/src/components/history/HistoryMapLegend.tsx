import { useTranslation } from "react-i18next";
import "./historyMap.css";

/**
 * 佛教史地图图例：籍贯 / 葬地 / 行迹站 / 空心＝坐标不确定 / 圆内数字＝同地人数 / 佛教重镇古名。
 * 地图里（HistoryMap showLegend）与全屏模式的左下卡片共用；颜色与 HistoryMap 的 COLORS、重镇层一致，深浅主题都有一套。
 */
export default function HistoryMapLegend({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <ul className={`hm-legend ${className}`.trim()} aria-label={t("history.map_legend_title")}>
      <li>
        <i className="hm-lg hm-lg--origin" aria-hidden />
        {t("history.map_legend_origin")}
      </li>
      <li>
        <i className="hm-lg hm-lg--burial" aria-hidden />
        {t("history.map_legend_burial")}
      </li>
      <li>
        <i className="hm-lg hm-lg--stop" aria-hidden>
          1
        </i>
        {t("history.map_legend_stop")}
      </li>
      <li>
        <i className="hm-lg hm-lg--hollow" aria-hidden />
        {t("history.map_legend_uncertain")}
      </li>
      <li>
        <i className="hm-lg hm-lg--count" aria-hidden>
          3
        </i>
        {t("history.map_legend_count")}
      </li>
      <li>
        <i className="hm-lg hm-lg--sacred" aria-hidden />
        <span className="hm-lg-sacred-text">{t("history.map_legend_sacred")}</span>
      </li>
    </ul>
  );
}
