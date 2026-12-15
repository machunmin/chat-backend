import type {
  PushChannel,
  PushPlusConfig,
  ServerChanConfig,
  DingTalkConfig,
  WeComConfig,
  FeishuConfig,
  DiscordConfig,
  TelegramConfig,
  BarkConfig,
  WebhookConfig,
  EmailConfig,
} from "./types";

export interface PushMessagePayload {
  roomName: string;
  senderNickname: string;
  msgType: string;
}

/**
 * 转换消息类型为友好中文标签
 */
export function getMsgTypeLabel(msgType: string): string {
  switch (msgType) {
    case "image":
      return "图片";
    case "audio":
      return "语音";
    case "file":
      return "文件";
    case "call":
      return "通话";
    case "text":
      return "文本";
    default:
      return "消息";
  }
}

/**
 * 按照严格规范格式化推送内容：
 * [房间名] 昵称：向您发送消息(消息类型)
 */
export function formatPushMessage(payload: PushMessagePayload): { title: string; body: string } {
  const room = payload.roomName || "聊天室";
  const sender = payload.senderNickname || "用户";
  const typeLabel = getMsgTypeLabel(payload.msgType);

  const title = `[${room}] 新消息提醒`;
  const body = `[${room}] ${sender}：向您发送消息(${typeLabel})`;

  return { title, body };
}

// ---------------- 基础工具：Web Crypto HMAC 签名 ----------------

const textEncoder = new TextEncoder();

async function hmacSha256Base64(secret: string, content: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, textEncoder.encode(content));
  let binary = "";
  const bytes = new Uint8Array(signature);
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// ---------------- 10 种推送渠道独立实现 ----------------

// 1. PushPlus 微信推送
async function pushToPushPlus(config: PushPlusConfig, title: string, body: string) {
  if (!config.token) throw new Error("PushPlus Token 未配置");
  const res = await fetch("http://www.pushplus.plus/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      token: config.token.trim(),
      title,
      content: body,
      topic: config.topic?.trim() || "",
      template: config.template || "txt",
    }),
  });
  const data = (await res.json()) as { code?: number; msg?: string };
  if (data.code !== 200) {
    throw new Error(data.msg || `PushPlus 推送失败 (Code ${data.code})`);
  }
}

// 2. Server酱·Turbo 微信推送
async function pushToServerChan(config: ServerChanConfig, title: string, body: string) {
  const sendKey = (config.sendKey || "").trim();
  if (!sendKey) throw new Error("Server酱 SendKey 未配置");
  const url = `https://sctapi.ftqq.com/${sendKey}.send`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ title, desp: body }),
  });
  const data = (await res.json()) as { code?: number; message?: string };
  if (data.code !== 0) {
    throw new Error(data.message || `Server酱推送失败 (Code ${data.code})`);
  }
}

// 3. 钉钉群机器人 (支持 Secret 加签)
async function pushToDingTalk(config: DingTalkConfig, title: string, body: string) {
  let webhook = (config.webhookUrl || "").trim();
  if (!webhook) throw new Error("钉钉 Webhook URL 未配置");

  if (config.secret && config.secret.trim()) {
    const timestamp = Date.now().toString();
    const stringToSign = `${timestamp}\n${config.secret.trim()}`;
    const sign = await hmacSha256Base64(config.secret.trim(), stringToSign);
    const delim = webhook.includes("?") ? "&" : "?";
    webhook = `${webhook}${delim}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
  }

  const res = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "text",
      text: { content: `${title}\n${body}` },
    }),
  });
  const data = (await res.json()) as { errcode?: number; errmsg?: string };
  if (data.errcode !== 0) {
    throw new Error(data.errmsg || `钉钉推送失败 (Code ${data.errcode})`);
  }
}

// 4. 企业微信群机器人
async function pushToWeCom(config: WeComConfig, title: string, body: string) {
  let url = (config.webhookUrl || "").trim();
  if (!url) throw new Error("企业微信 Webhook URL 未配置");
  if (!url.startsWith("http")) {
    url = `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${url}`;
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      msgtype: "text",
      text: { content: `${title}\n${body}` },
    }),
  });
  const data = (await res.json()) as { errcode?: number; errmsg?: string };
  if (data.errcode !== 0) {
    throw new Error(data.errmsg || `企业微信推送失败 (Code ${data.errcode})`);
  }
}

// 5. 飞书自定义机器人 (支持 Secret 签名)
async function pushToFeishu(config: FeishuConfig, title: string, body: string) {
  const url = (config.webhookUrl || "").trim();
  if (!url) throw new Error("飞书 Webhook URL 未配置");

  const payload: Record<string, unknown> = {
    msg_type: "text",
    content: { text: `${title}\n${body}` },
  };

  if (config.secret && config.secret.trim()) {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const stringToSign = `${timestamp}\n${config.secret.trim()}`;
    const sign = await hmacSha256Base64(config.secret.trim(), stringToSign);
    payload.timestamp = timestamp;
    payload.sign = sign;
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { code?: number; msg?: string };
  if (data.code !== 0 && data.code !== undefined) {
    throw new Error(data.msg || `飞书推送失败 (Code ${data.code})`);
  }
}

// 6. Discord Webhook
async function pushToDiscord(config: DiscordConfig, title: string, body: string) {
  const url = (config.webhookUrl || "").trim();
  if (!url) throw new Error("Discord Webhook URL 未配置");

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      username: "EdgeChat",
      embeds: [
        {
          title,
          description: body,
          color: 0x5865f2,
          timestamp: new Date().toISOString(),
        },
      ],
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Discord 推送失败: ${res.status} ${errText}`);
  }
}

// 7. Telegram Bot
async function pushToTelegram(config: TelegramConfig, title: string, body: string) {
  const token = (config.botToken || "").trim();
  const chatId = (config.chatId || "").trim();
  if (!token || !chatId) throw new Error("Telegram BotToken 或 ChatID 未配置");

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const text = `<b>${title}</b>\n\n${body}`;

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: "HTML",
    }),
  });
  const data = (await res.json()) as { ok: boolean; description?: string };
  if (!data.ok) {
    throw new Error(data.description || "Telegram 消息发送失败");
  }
}

// 8. Bark 苹果推送
async function pushToBark(config: BarkConfig, title: string, body: string) {
  const deviceKey = (config.deviceKey || "").trim();
  if (!deviceKey) throw new Error("Bark DeviceKey 未配置");

  let base = (config.serverUrl || "").trim() || "https://api.day.app";
  base = base.replace(/\/+$/, "");

  const url = `${base}/push`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_key: deviceKey,
      title,
      body,
      group: config.group?.trim() || "EdgeChat",
      sound: config.sound?.trim() || "minuet",
    }),
  });
  const data = (await res.json()) as { code?: number; message?: string };
  if (data.code !== 200 && data.code !== undefined) {
    throw new Error(data.message || `Bark 推送失败 (Code ${data.code})`);
  }
}

// 9. 通用自定义 JSON POST
async function pushToWebhook(config: WebhookConfig, title: string, body: string, payload: PushMessagePayload) {
  const url = (config.url || "").trim();
  if (!url) throw new Error("自定义 Webhook URL 未配置");

  let customHeaders: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.headersJson && config.headersJson.trim()) {
    try {
      const parsed = JSON.parse(config.headersJson);
      if (typeof parsed === "object" && parsed !== null) {
        customHeaders = { ...customHeaders, ...parsed };
      }
    } catch {
      // 忽略 Header 解析错误
    }
  }

  const res = await fetch(url, {
    method: "POST",
    headers: customHeaders,
    body: JSON.stringify({
      event: "offline_message",
      title,
      body,
      roomName: payload.roomName,
      senderNickname: payload.senderNickname,
      msgType: payload.msgType,
      typeLabel: getMsgTypeLabel(payload.msgType),
      timestamp: Date.now(),
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`自定义 Webhook 响应失败: ${res.status} ${errText}`);
  }
}

// 10. 邮件推送 (默认对接 Resend，同时兼容标准 REST 邮件代理)
async function pushToEmail(config: EmailConfig, title: string, body: string) {
  const apiKey = (config.apiKey || "").trim();
  const toEmail = (config.toEmail || "").trim();
  if (!apiKey || !toEmail) throw new Error("邮件推送 API Key 或收件邮箱未配置");

  const serviceUrl = (config.serviceUrl || "").trim() || "https://api.resend.com/emails";
  const fromEmail = (config.fromEmail || "").trim() || "EdgeChat <onboarding@resend.dev>";

  const res = await fetch(serviceUrl, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: fromEmail,
      to: [toEmail],
      subject: title,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; padding: 20px; background-color: #f6f8fa; border-radius: 8px;">
          <h2 style="color: #24292f; margin-top: 0;">${title}</h2>
          <div style="background: #ffffff; padding: 16px; border: 1px solid #d0d7de; border-radius: 6px; font-size: 15px; color: #1f2328; line-height: 1.6;">
            ${body}
          </div>
          <p style="margin-top: 16px; font-size: 12px; color: #656d76;">
            此邮件由 EdgeChat 在您处于离线状态时自动发出，请登录聊天室查看详情。
          </p>
        </div>
      `,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`邮件发送失败: ${res.status} ${errText}`);
  }
}

// ---------------- 统一分发与测试入口 ----------------

/**
 * 执行推送总入口
 */
export async function sendOfflinePush(
  channel: PushChannel,
  configRaw: unknown,
  payload: PushMessagePayload
): Promise<{ success: boolean; error?: string }> {
  try {
    const { title, body } = formatPushMessage(payload);
    const config = (typeof configRaw === "string" ? JSON.parse(configRaw) : configRaw) || {};

    switch (channel) {
      case "pushplus":
        await pushToPushPlus(config as PushPlusConfig, title, body);
        break;
      case "serverchan":
        await pushToServerChan(config as ServerChanConfig, title, body);
        break;
      case "dingtalk":
        await pushToDingTalk(config as DingTalkConfig, title, body);
        break;
      case "wecom":
        await pushToWeCom(config as WeComConfig, title, body);
        break;
      case "feishu":
        await pushToFeishu(config as FeishuConfig, title, body);
        break;
      case "discord":
        await pushToDiscord(config as DiscordConfig, title, body);
        break;
      case "telegram":
        await pushToTelegram(config as TelegramConfig, title, body);
        break;
      case "bark":
        await pushToBark(config as BarkConfig, title, body);
        break;
      case "webhook":
        await pushToWebhook(config as WebhookConfig, title, body, payload);
        break;
      case "email":
        await pushToEmail(config as EmailConfig, title, body);
        break;
      default:
        throw new Error(`未知的推送渠道类型: ${channel}`);
    }

    return { success: true };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return { success: false, error: errorMsg };
  }
}

/**
 * 用户在设置页面点击【测试推送】时的验证函数
 */
export async function testPushChannel(
  channel: PushChannel,
  configRaw: unknown
): Promise<{ success: boolean; error?: string }> {
  const testPayload: PushMessagePayload = {
    roomName: "系统测试通知",
    senderNickname: "EdgeChat小助手",
    msgType: "text",
  };
  return sendOfflinePush(channel, configRaw, testPayload);
    }
