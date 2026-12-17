import type { WeixinPort, WeixinStatus } from "../ports";

// Browser preview has no native credentials or worker. Never simulate a linked account.
const idle = async (): Promise<WeixinStatus> => ({
  phase: "idle", targetIds: [], busy: false, remembered: false, autoConnect: false, queued: 0,
});
const unsupported = async (): Promise<never> => {
  throw new Error("weixin-unavailable-in-preview");
};

export const mockWeixinPort: WeixinPort = {
  history: async () => [],
  forkSession: unsupported,
  targets: async () => [],
  status: idle,
  replyToQuestion: unsupported,
  connect: unsupported,
  configure: unsupported,
  pause: unsupported,
  resume: unsupported,
  pin: unsupported,
  disconnect: idle,
  setPowerMode: unsupported,
  configureDesktopWorker: unsupported,
  manageServer: unsupported,
};
