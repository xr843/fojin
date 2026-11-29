import "@testing-library/jest-dom/vitest";
// Mirror main.tsx: bridge antd v5's static message/Modal/notification methods
// to React 19's render API. Without it these render nothing (see
// src/test/antdStaticMethods.test.tsx and main.tsx).
import "@ant-design/v5-patch-for-react-19";
// Initialize i18n for component tests — zh resources are bundled inline, so
// t() resolves synchronously. Pin the language so jsdom's navigator locale
// (en-US) can't flip tests to a backend-loaded locale.
import "./pinUiLang";
import i18n from "../i18n";
import { configure } from "@testing-library/react";
i18n.changeLanguage("zh");

// findBy*/waitFor 默认只等 1 秒：机器忙时（CI 并行、本机同时跑别的）懒加载页面渲染慢，
// ReadPage「续论疏部」、HistoryPage「玄奘」等用例会偶发超时（2026-11-29 本机三次里红一次）。放宽到 3 秒；
// 正常情况下元素一出现就返回，不会拖慢测试。
configure({ asyncUtilTimeout: 3000 });

// jsdom ships no matchMedia. antd's responsive Grid/useBreakpoint and
// useTheme's prefers-color-scheme probe call it on mount and throw without this.
if (!window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
}
