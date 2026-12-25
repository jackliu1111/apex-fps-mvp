import {createLocalHelperClient} from "/cut/local-helper-client.mjs";

const byId = id => document.getElementById(id);

export function mountRoomLocalHelperUI({client = createLocalHelperClient(), onNotice} = {}) {
  const toggleBtn = byId("localHelperToggle");
  const toggleText = byId("localHelperToggleText");
  const dialog = byId("localHelperDialog");
  if (!toggleBtn || !dialog) return {client, render: () => {}};

  const form = byId("localHelperForm");
  const addrInput = byId("localHelperAddr");
  const tokenInput = byId("localHelperToken");
  const connectBtn = byId("localHelperConnect");
  const disconnectBtn = byId("localHelperDisconnect");
  const badge = byId("localHelperBadge");
  const feedback = byId("localHelperFeedback");
  const lnaGuide = byId("localHelperLnaGuide");

  function errorMessage(state) {
    switch (state.errorCode) {
      case "invalid_origin":
        return "仅允许连接本机地址（127.0.0.1:<端口> 或 localhost:<端口>）。";
      case "token_required":
        return "已检测到本地伴生助手，请输入会话口令（Token），或直接点击助手打印的配对链接。";
      case "invalid_token":
        return "会话口令不匹配，请核对助手终端中的最新 Token 后重试。";
      case "lna_blocked_or_not_running":
        return "连接未成功：可能是本地伴生助手尚未启动，或浏览器拦截了「本地网络访问（LNA）」权限。请按下方步骤放行后重试；不连接助手也可正常使用纯浏览器模式。";
      case "timeout":
        return "连接本地伴生助手超时，请确认助手程序正在运行。";
      case "origin_rejected":
        return "本地伴生助手拒绝了当前页面来源。";
      case "unreachable":
        return "无法连接到该本机地址，请确认本地伴生助手已启动且端口一致。";
      default:
        return state.errorDetail || "";
    }
  }

  function render(state = client.getState()) {
    toggleBtn.dataset.helperState = state.status;
    if (toggleText) {
      toggleText.textContent = state.status === "connected"
        ? "本地助手 · 已连"
        : state.status === "paired_pending"
          ? "本地助手 · 待连接"
          : "本地助手";
    }
    if (addrInput && document.activeElement !== addrInput) {
      addrInput.value = state.addr || "127.0.0.1:18794";
    }
    if (tokenInput && document.activeElement !== tokenInput) {
      tokenInput.value = state.token || "";
    }
    if (badge) {
      badge.dataset.state = state.status;
      badge.textContent = state.status === "connected"
        ? `已连接 · v${state.version || "0.1"} (${state.platform || "local"})`
        : state.status === "connecting"
          ? "正在连接…"
          : state.status === "paired_pending"
            ? "已载入配对凭证 · 点击连接"
            : state.status === "auth_required"
              ? "需要会话口令"
              : state.status === "error"
                ? "连接未就绪"
                : "未连接（纯浏览器模式）";
    }
    if (feedback) {
      const text = state.status === "connected"
        ? "已与本机伴生助手配对成功。后续目录监听、防锁导出与本地缓存将通过此连接提供增强能力。"
        : state.status === "paired_pending"
          ? "已从启动链接读取本机配对信息并清除地址栏凭证。请点击下方「连接本地助手」完成浏览器一次性授权。"
          : errorMessage(state);
      feedback.textContent = text;
      feedback.hidden = !text;
      feedback.dataset.tone = state.status === "connected"
        ? "ok"
        : (state.status === "error" || state.status === "auth_required")
          ? "error"
          : "info";
    }
    if (lnaGuide) {
      lnaGuide.open = state.errorCode === "lna_blocked_or_not_running";
    }
    if (connectBtn) {
      connectBtn.disabled = state.status === "connecting";
      connectBtn.textContent = state.status === "connected"
        ? "重新校验连接"
        : state.status === "connecting"
          ? "连接中…"
          : "连接本地助手";
    }
    if (disconnectBtn) {
      disconnectBtn.hidden = state.status !== "connected" && !state.token;
    }
  }

  toggleBtn.onclick = () => {
    render();
    if (!dialog.open) dialog.showModal();
  };

  if (form) {
    form.onsubmit = async event => {
      event.preventDefault();
      const next = await client.connect({
        addr: addrInput?.value,
        token: tokenInput?.value,
      });
      if (next.status === "connected") {
        onNotice?.("已连接本地伴生助手");
      }
    };
  }

  if (disconnectBtn) {
    disconnectBtn.onclick = () => {
      client.disconnect();
      onNotice?.("已断开本地伴生助手，继续使用纯浏览器模式");
    };
  }

  client.subscribe(render);
  render();
  return {client, render};
}
