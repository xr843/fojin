import { Button, Popconfirm, message } from "antd";
import { DeleteOutlined } from "@ant-design/icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import axios from "axios";
import { removeBookmark } from "../api/client";

/** 个人中心「我的收藏」每行的删除键。整行可点（打开经文），所以点击不能冒泡出去。 */
export default function BookmarkRemoveButton({ textId }: { textId: number }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: async () => {
      try {
        await removeBookmark(textId);
      } catch (err) {
        // 404 = 已在别的页面取消过，结果正是读者要的，不报「操作失败」。
        if (!axios.isAxiosError(err) || err.response?.status !== 404) throw err;
      }
    },
    // 花括号不能省：message.* 的返回值要等提示消失（约 3 秒）才完成，返回出去会让
    // 下面的重取跟着等，删掉的那条还会在列表里停 3 秒。
    onSuccess: () => { message.success(t("reader.bookmark.removed")); },
    onError: () => { message.error(t("reader.bookmark.failed")); },
    // 失败也重取，让列表与服务器一致。
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["bookmark", textId] });
      return queryClient.invalidateQueries({ queryKey: ["bookmarks"] });
    },
  });

  return (
    // 包一层而不是只在按钮上拦：确认气泡虽渲染在 body 下，React 事件仍沿组件树
    // 冒泡到这一行，点「删除 / 取消」会顺带跳去经文页。
    <span onClick={(e) => e.stopPropagation()}>
      <Popconfirm
        title={t("profile.bookmark_delete_confirm")}
        okText={t("profile.delete")}
        cancelText={t("auth.cancel")}
        onConfirm={() => remove.mutate()}
      >
        <Button type="link" size="small" danger icon={<DeleteOutlined />} loading={remove.isPending}>
          {t("profile.delete")}
        </Button>
      </Popconfirm>
    </span>
  );
}
