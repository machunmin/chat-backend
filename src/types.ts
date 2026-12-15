import type { ChatRoom, UserInbox } from "./durable-objects";

export interface Env {
  DB: D1Database;
  CHAT_ROOM: DurableObjectNamespace<ChatRoom>;
  USER_INBOX: DurableObjectNamespace<UserInbox>;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN?: string;
  JWT_SECRET?: string;
  REGISTER_CODE?: string;
  TURNIX_TOKEN?: string;
}

export interface JWTPayload {
  uid: string;
  username: string;
  nickname: string;
  avatarColor: string;
  exp: number;
}

// ---------------- 10 种推送渠道联合类型 ----------------
export type PushChannel =
  | "pushplus"
  | "serverchan"
  | "dingtalk"
  | "wecom"
  | "feishu"
  | "discord"
  | "telegram"
  | "bark"
  | "webhook"
  | "email";

// 各渠道配置项定义
export interface PushPlusConfig {
  token: string;
  topic?: string;
  template?: "html" | "txt" | "json" | "markdown";
}

export interface ServerChanConfig {
  sendKey: string;
}

export interface DingTalkConfig {
  webhookUrl: string;
  secret?: string; // 加签密钥 (SEC...)
}

export interface WeComConfig {
  webhookUrl: string; // 企业微信机器人 Webhook 完整地址或 key
}

export interface FeishuConfig {
  webhookUrl: string;
  secret?: string; // 签名校验密钥
}

export interface DiscordConfig {
  webhookUrl: string;
}

export interface TelegramConfig {
  botToken: string;
  chatId: string;
}

export interface BarkConfig {
  deviceKey: string;
  serverUrl?: string; // 默认为 https://api.day.app
  group?: string;
  sound?: string;
}

export interface WebhookConfig {
  url: string;
  headersJson?: string; // 自定义 JSON 格式 Header，如 {"Authorization": "Bearer xxx"}
}

export interface EmailConfig {
  apiKey: string; // Resend API Key 或通用邮件 API Key
  toEmail: string; // 接收提醒的邮箱地址
  fromEmail?: string; // 自定义发件邮箱 (选填，默认 on-behalf)
  serviceUrl?: string; // 默认使用 Resend: https://api.resend.com/emails
}

export type AnyPushConfig =
  | PushPlusConfig
  | ServerChanConfig
  | DingTalkConfig
  | WeComConfig
  | FeishuConfig
  | DiscordConfig
  | TelegramConfig
  | BarkConfig
  | WebhookConfig
  | EmailConfig;

export interface UserPushConfigRow {
  user_id: string;
  enabled: number;
  channel: PushChannel;
  config_json: string;
  updated_at: number;
}

// Durable Objects 之间通知的消息体
export interface InboxNotifyBody {
  roomId: string;
  roomType: "dm" | "group";
  targetId: string;
  displayName: string;
  avatarColor: string;
  lastMsg: string;
  lastSender: string;
  lastTime: number;
  incrementUnread: boolean;
  isMentioned: boolean;
  senderId: string;
  msgType?: string; // 新增：text | image | audio | file | call 等
}
