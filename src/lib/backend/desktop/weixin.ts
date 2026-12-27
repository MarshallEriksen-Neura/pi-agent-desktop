import type { WeixinDesktopWorkerStatus, WeixinPort, WeixinPowerStatus, WeixinRecord, WeixinServerStatus, WeixinSessionFork, WeixinStatus, WeixinTarget } from "../ports/weixin";
import { desktopInvoke } from "./invoke";

export const desktopWeixinPort: WeixinPort = {
  history: (beforeId) => desktopInvoke<WeixinRecord[]>("weixin_history", { beforeId }),
  forkSession: (id, serverProfileId) => desktopInvoke<WeixinSessionFork>("weixin_fork_session", { id, serverProfileId }),
  targets: () => desktopInvoke<WeixinTarget[]>("weixin_targets"),
  status: () => desktopInvoke<WeixinStatus>("weixin_status"),
  replyToQuestion: ({ taskId, revision, text }) =>
    desktopInvoke<void>("weixin_reply_to_question", { taskId, revision, text }),
  connect: (targetIds, replies, remember) =>
    desktopInvoke<WeixinStatus>("weixin_connect", { targetIds, replies, remember }),
  configure: (targetIds, autoConnect, replies) =>
    desktopInvoke<WeixinStatus>("weixin_configure", { targetIds, autoConnect, replies }),
  pause: () => desktopInvoke<WeixinStatus>("weixin_pause"),
  resume: () => desktopInvoke<WeixinStatus>("weixin_resume"),
  pin: (pin) => desktopInvoke<WeixinStatus>("weixin_pin", { pin }),
  disconnect: () => desktopInvoke<WeixinStatus>("weixin_disconnect"),
  setPowerMode: (mode) => desktopInvoke<WeixinPowerStatus>("weixin_set_power_mode", { mode }),
  configureDesktopWorker: (profileId, workspaceIds) =>
    desktopInvoke<WeixinDesktopWorkerStatus>("weixin_desktop_worker_configure", { profileId, workspaceIds }),
  manageServer: (input) => desktopInvoke<WeixinServerStatus>("weixin_server_manage", { input }),
};
