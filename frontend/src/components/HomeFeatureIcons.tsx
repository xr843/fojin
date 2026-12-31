import type { ReactNode } from "react";

/**
 * 五个板块的图标：莲花对话框 · 展开的经书 · 线装书 · 藏经阁 · 手卷。首页功能卡和顶部导航、
 * 手机底部栏共用一套（2026-12-31 前导航用的是 antd 的机器人脸、文件、服务器机柜、组织架构图，
 * 和首页卡片各画各的）。
 * 尺寸跟随 font-size（1em），颜色跟随 currentColor；纯装饰，名称由旁边的文字给出。
 *
 * `nav`：用在导航、底部栏这类小尺寸处。外面包一层 antd 的 `.anticon`，对齐方式、与文字的间距
 * 就和原来的 antd 图标一样；线条加粗一档，缩到十几像素时不发虚。
 */
type IconProps = { nav?: boolean };

function Icon({ children, nav }: IconProps & { children: ReactNode }) {
  const svg = (
    <svg
      className={nav ? undefined : "home-feature-icon"}
      viewBox="0 0 28 28"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={nav ? 2 : 1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
  return nav ? (
    <span role="img" aria-hidden="true" className="anticon fj-nav-icon">
      {svg}
    </span>
  ) : (
    svg
  );
}

export const AskIcon = ({ nav }: IconProps) => (
  <Icon nav={nav}>
    <path d="M5 5.5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8.2L9.5 24v-4.5H5a2 2 0 0 1-2-2v-10a2 2 0 0 1 2-2z" />
    <path d="M14 8.6c1.9 1.9 1.9 5 0 7.2-1.9-2.2-1.9-5.3 0-7.2z" />
    <path d="M14 15.8c-2.9.4-5-1.1-5.6-3.7 1.4-.2 2.6.1 3.6.9M14 15.8c2.9.4 5-1.1 5.6-3.7-1.4-.2-2.6.1-3.6.9" />
  </Icon>
);

export const ReadIcon = ({ nav }: IconProps) => (
  <Icon nav={nav}>
    <path d="M14 7.2C11.4 5.5 8 5 4 5.2v15.6c4-.2 7.4.3 10 2 2.6-1.7 6-2.2 10-2V5.2c-4-.2-7.4.3-10 2z" />
    <path d="M14 7.2v15.6" />
    <path
      strokeWidth={1.3}
      d="M7.2 9.4c1.4.1 2.6.3 3.7.8M7.2 13c1.4.1 2.6.3 3.7.8M20.8 9.4c-1.4.1-2.6.3-3.7.8M20.8 13c-1.4.1-2.6.3-3.7.8"
    />
  </Icon>
);

export const DictIcon = ({ nav }: IconProps) => (
  <Icon nav={nav}>
    <rect x="5.5" y="4" width="17" height="20" rx="1.2" />
    <path d="M9.8 4v20M5.5 8h4.3M5.5 12h4.3M5.5 16h4.3M5.5 20h4.3" />
    <rect x="13.2" y="7.2" width="5.6" height="9.4" rx=".6" />
  </Icon>
);

export const SourcesIcon = ({ nav }: IconProps) => (
  <Icon nav={nav}>
    <path d="M14 3.5v2.2M4 12.2c4.4-.6 7.9-2.9 10-6.5 2.1 3.6 5.6 5.9 10 6.5" />
    <path d="M7.3 12v4.2M20.7 12v4.2M3 19.2c2.9-.2 4.6-1.2 5.5-3h11c.9 1.8 2.6 2.8 5.5 3" />
    <path d="M7 19.2v5.3h14v-5.3M12 24.5v-3.3h4v3.3" />
  </Icon>
);

export const HistoryIcon = ({ nav }: IconProps) => (
  <Icon nav={nav}>
    <path strokeWidth={2.6} d="M5 4.5v19M23 4.5v19" />
    <path d="M5 7.5h18M5 20.5h18" />
    <path strokeWidth={1.5} d="M8 17.3l3.6-5.3 2.5 3.3 2-2.6 3.6 4.6" />
  </Icon>
);
